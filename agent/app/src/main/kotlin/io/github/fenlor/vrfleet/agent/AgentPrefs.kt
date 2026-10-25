package io.github.fenlor.vrfleet.agent

import android.annotation.SuppressLint
import android.content.Context
import android.provider.Settings
import io.github.fenlor.vrfleet.agent.core.IdentityStore

/** App-private settings: the server's device token and label, plus dev overrides of the build config. */
class AgentPrefs(private val ctx: Context) : IdentityStore {
    private val p = ctx.getSharedPreferences("agent", Context.MODE_PRIVATE)

    override val deviceToken: String? get() = p.getString("deviceToken", null)
    override val deviceId: String? get() = p.getString("deviceId", null)
    override val label: String? get() = p.getString("label", null)

    override fun saveRegistration(deviceId: String, token: String?) {
        val e = p.edit().putString("deviceId", deviceId)
        if (token != null) e.putString("deviceToken", token)
        e.apply()
    }

    override fun saveLabel(label: String?) = p.edit().putString("label", label).apply()

    override fun clearToken() = p.edit().remove("deviceToken").remove("deviceId").apply()

    /** Debug builds can override these with intent extras on StatusActivity (see README). */
    var serverUrl: String
        get() = p.getString("serverUrl", null) ?: BuildConfig.SERVER_URL
        set(v) = p.edit().putString("serverUrl", v).apply()

    var enrolmentSecret: String
        get() = p.getString("enrolmentSecret", null) ?: BuildConfig.ENROLMENT_SECRET
        set(v) = p.edit().putString("enrolmentSecret", v).apply()

    /**
     * Headset serial if the OS lets us read it, otherwise a stable per-install id. Normal apps can't
     * call Build.getSerial(); ro.serialno may or may not be readable on Horizon OS (to check on a
     * headset). The capture host knows the real serial over ADB and can match on IP.
     */
    @SuppressLint("HardwareIds", "PrivateApi")
    fun serial(): String {
        for (prop in listOf("ro.serialno", "ro.boot.serialno")) {
            val v = try {
                Class.forName("android.os.SystemProperties").getMethod("get", String::class.java).invoke(null, prop) as String?
            } catch (e: Exception) {
                null
            }
            if (!v.isNullOrBlank() && v != "unknown") return v
        }
        return "aid-" + Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ANDROID_ID)
    }
}
