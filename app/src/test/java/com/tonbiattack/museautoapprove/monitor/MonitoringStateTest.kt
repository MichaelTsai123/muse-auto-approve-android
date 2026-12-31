package com.tonbiattack.museautoapprove.monitor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MonitoringStateTest {

    @Test
    fun foreground_with_screen_on_monitors() {
        assertEquals(MonitoringState.FOREGROUND, MonitoringState.of(true, true, false))
        assertTrue(MonitoringState.of(true, true, false).isMonitoring)
    }

    @Test
    fun screen_off_stops_monitoring() {
        assertEquals(MonitoringState.SCREEN_OFF, MonitoringState.of(true, false, false))
        assertFalse(MonitoringState.of(true, false, false).isMonitoring)
    }

    @Test
    fun background_stops_monitoring() {
        assertEquals(MonitoringState.BACKGROUND, MonitoringState.of(false, true, false))
        assertFalse(MonitoringState.of(false, true, false).isMonitoring)
    }

    @Test
    fun emergency_stop_wins_over_everything() {
        assertEquals(MonitoringState.EMERGENCY, MonitoringState.of(true, true, true))
        assertFalse(MonitoringState.EMERGENCY.isMonitoring)
    }

    @Test
    fun opted_in_service_can_monitor_when_backgrounded_or_screen_off() {
        assertEquals(MonitoringState.BACKGROUND_SERVICE, MonitoringState.of(false, true, false, true))
        assertEquals(MonitoringState.BACKGROUND_SERVICE, MonitoringState.of(true, false, false, true))
        assertTrue(MonitoringState.of(false, false, false, true).isMonitoring)
        assertEquals(MonitoringState.FOREGROUND, MonitoringState.of(true, true, false, true))
    }

    @Test
    fun emergency_stop_overrides_background_service() {
        assertEquals(MonitoringState.EMERGENCY, MonitoringState.of(false, false, true, true))
        assertFalse(MonitoringState.of(false, false, true, true).isMonitoring)
    }
}
