package com.tonbiattack.museautoapprove.monitor

import android.content.Context
import com.tonbiattack.museautoapprove.MuseController

/**
 * Single in-process owner for the WebView and approval engine.
 * All methods run on the main thread. The UI and service share policy, history,
 * rate limits and the same logged-in WebView, not two competing pages.
 */
internal object MonitoringSession {
    private var controller: MuseController? = null
    private var uiOwner: Any? = null
    private var serviceOwner: Any? = null

    fun acquireUi(context: Context, owner: Any): MuseController {
        if (uiOwner != null && uiOwner !== owner) controller?.releaseBrowserHost()
        return (controller ?: MuseController(context.applicationContext).also { controller = it })
            .also { uiOwner = owner }
    }

    fun ownsUi(owner: Any): Boolean = uiOwner === owner

    fun releaseUi(owner: Any) {
        if (!ownsUi(owner)) return
        uiOwner = null
        controller?.onLanguageChanged = null
        controller?.requestFileChooser = null
        controller?.setForeground(false)
        controller?.setActivityVisible(false)
        controller?.releaseBrowserHost()
        disposeIfUnused()
    }

    /** Do not start monitoring after process death or without an existing app-owned page. */
    fun acquireService(owner: Any): MuseController? {
        val session = controller ?: return null
        if (serviceOwner != null && serviceOwner !== owner) return null
        if (uiOwner == null && serviceOwner == null) return null
        if (!session.canStartBackgroundMonitoring()) return null
        serviceOwner = owner
        session.setBackgroundActive(true)
        return session
    }

    fun releaseService(owner: Any) {
        if (serviceOwner !== owner) return
        serviceOwner = null
        controller?.setBackgroundActive(false)
        disposeIfUnused()
    }

    private fun disposeIfUnused() {
        if (uiOwner != null || serviceOwner != null) return
        controller?.shutdown()
        controller = null
    }
}
