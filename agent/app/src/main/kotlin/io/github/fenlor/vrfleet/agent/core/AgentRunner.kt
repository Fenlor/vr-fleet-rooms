package io.github.fenlor.vrfleet.agent.core

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/** Reconnect delay: 1 s doubling to a 30 s cap (spec), with +/-25 % jitter so a fleet doesn't reconnect in lockstep. */
class Backoff(private val minMs: Long = 1_000, private val maxMs: Long = 30_000, private val random: Random = Random.Default) {
    private var next = minMs

    fun nextDelayMs(): Long {
        val base = next
        next = (next * 2).coerceAtMost(maxMs)
        return (base * (0.75 + random.nextDouble() * 0.5)).toLong()
    }

    fun reset() {
        next = minMs
    }
}

enum class ConnectionState { CONNECTING, CONNECTED, REGISTERED, WAITING }

/**
 * Keeps one WebSocket to the control server open and drives AgentCore. Everything that touches the
 * core runs on a single executor thread. Plain JVM (OkHttp), so it also runs in tests.
 */
class AgentRunner(
    private val serverUrl: () -> String,
    private val makeCore: (Transport) -> AgentCore,
    private val log: (String) -> Unit = {},
    private val onState: (ConnectionState) -> Unit = {},
) {
    private val exec: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "agent").apply { isDaemon = true }
    }
    private val client = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS) // detect dead Wi-Fi links even when idle
        .connectTimeout(10, TimeUnit.SECONDS)
        .build()
    private val backoff = Backoff()
    private var ws: WebSocket? = null
    private var stopped = false
    @Volatile var state = ConnectionState.WAITING
        private set

    val core: AgentCore = makeCore(Transport { text -> ws?.send(text) ?: false })

    fun start() {
        exec.execute { connect() }
        exec.scheduleWithFixedDelay({ safely { core.tick(); if (core.registered) setState(ConnectionState.REGISTERED) } }, 1, 1, TimeUnit.SECONDS)
    }

    fun stop() {
        exec.execute {
            stopped = true
            ws?.close(1000, "agent stopping")
            ws = null
        }
        exec.shutdown()
        client.dispatcher.executorService.shutdown()
    }

    /**
     * Announce a shutdown and close the socket cleanly, waiting at most [waitMs] so the OS isn't held
     * up. Called from the shutdown broadcast.
     */
    fun shutdownNow(waitMs: Long = 1000) {
        val done = java.util.concurrent.CountDownLatch(1)
        onAgentThread {
            safely { core.onShutdown() }
            stopped = true
            ws?.close(1001, "headset shutting down")
            done.countDown()
        }
        done.await(waitMs, TimeUnit.MILLISECONDS)
    }

    /** Run on the agent thread (for platform callbacks that want to poke the core). */
    fun post(block: (AgentCore) -> Unit) = onAgentThread { safely { block(core) } }

    /** OkHttp callbacks can still arrive after stop(); once the executor is shut down they're dropped. */
    private fun onAgentThread(block: () -> Unit) {
        try {
            exec.execute(block)
        } catch (e: RejectedExecutionException) {
            // stopped
        }
    }

    private fun connect() {
        if (stopped) return
        val url = serverUrl()
        setState(ConnectionState.CONNECTING)
        log("connecting to $url")
        val request = try {
            Request.Builder().url(url).build()
        } catch (e: IllegalArgumentException) {
            log("bad server URL '$url': ${e.message}")
            return retry()
        }
        lateinit var socket: WebSocket
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = onAgentThread {
                if (socket !== ws) return@onAgentThread
                setState(ConnectionState.CONNECTED)
                safely { core.onOpen() }
            }

            override fun onMessage(webSocket: WebSocket, text: String) = onAgentThread {
                if (socket !== ws) return@onAgentThread
                val wasRegistered = core.registered
                safely { core.onMessage(text) }
                if (!wasRegistered && core.registered) {
                    backoff.reset()
                    setState(ConnectionState.REGISTERED)
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = onAgentThread {
                closed(socket, code, reason)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = onAgentThread {
                closed(socket, null, t.message ?: t.javaClass.simpleName)
            }
        })
        ws = socket
    }

    private fun closed(socket: WebSocket, code: Int?, reason: String) {
        if (socket !== ws) return
        ws = null
        safely { core.onClosed() }
        log("disconnected (${code ?: "failure"}: $reason)")
        if (code == 4003 && core.usedToken()) {
            // Our token is no longer known (server reset or device removed): register again.
            log("device token rejected; will re-register with the enrolment secret")
            core.forgetToken()
        }
        retry()
    }

    private fun retry() {
        if (stopped) return
        setState(ConnectionState.WAITING)
        val delay = backoff.nextDelayMs()
        log("reconnecting in ${delay / 1000.0} s")
        exec.schedule({ connect() }, delay, TimeUnit.MILLISECONDS)
    }

    private fun setState(s: ConnectionState) {
        if (state != s) {
            state = s
            onState(s)
        }
    }

    private inline fun safely(block: () -> Unit) {
        try {
            block()
        } catch (e: Exception) {
            log("agent error: $e")
        }
    }
}
