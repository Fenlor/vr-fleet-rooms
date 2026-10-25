package io.github.fenlor.vrfleet.agent

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView

/** Plays a video activity (2D for now; 180/360 needs a VR player and is not covered yet). */
class PlayerActivity : Activity() {
    private var player: ExoPlayer? = null

    private val close = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) = finish()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val view = PlayerView(this)
        setContentView(view)
        title = intent.getStringExtra(EXTRA_LABEL) ?: "Video"
        val p = ExoPlayer.Builder(this).build()
        player = p
        view.player = p
        p.addListener(object : Player.Listener {
            override fun onPlayerError(error: PlaybackException) {
                AgentService.log("video error: ${error.errorCodeName} ${error.message}")
            }
        })
        intent.data?.let { p.setMediaItem(MediaItem.fromUri(it)) }
        p.prepare()
        p.playWhenReady = true
        registerReceiver(close, IntentFilter(ACTION_CLOSE), RECEIVER_NOT_EXPORTED)
    }

    override fun onDestroy() {
        unregisterReceiver(close)
        player?.release()
        player = null
        super.onDestroy()
    }

    companion object {
        const val ACTION_CLOSE = "io.github.fenlor.vrfleet.agent.CLOSE_PLAYER"
        const val EXTRA_LABEL = "label"
    }
}
