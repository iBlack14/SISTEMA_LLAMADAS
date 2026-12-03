package com.voipvc.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DialGuardTest {
    @Test fun clearsTerminalCommandWhenTelecomAndCallServiceAgreePhoneIsIdle() {
        val result = DialGuard.evaluate(
            telecomInCall = false,
            authoritativeNoLiveCalls = true,
            hasActiveCommand = true,
            lastCallState = "ended"
        )
        assertTrue(result.clearStaleTracking)
        assertFalse(result.rejectDial)
    }

    @Test fun clearsTerminalCommandWhenTelecomFlagIsStaleButCallServiceSeesNoCalls() {
        val result = DialGuard.evaluate(
            telecomInCall = true,
            authoritativeNoLiveCalls = true,
            hasActiveCommand = true,
            lastCallState = "ended"
        )
        assertTrue(result.clearStaleTracking)
        assertFalse(result.rejectDial)
    }

    @Test fun stillRejectsWhenCallServiceSeesLiveCall() {
        val result = DialGuard.evaluate(
            telecomInCall = true,
            authoritativeNoLiveCalls = false,
            hasActiveCommand = true,
            lastCallState = "ended"
        )
        assertFalse(result.clearStaleTracking)
        assertTrue(result.rejectDial)
        assertEquals("telecom_in_call", result.reason)
    }

    @Test fun stillRejectsWhenCallServiceCannotConfirmPhoneIsIdle() {
        val result = DialGuard.evaluate(
            telecomInCall = true,
            authoritativeNoLiveCalls = null,
            hasActiveCommand = true,
            lastCallState = "ended"
        )
        assertFalse(result.clearStaleTracking)
        assertTrue(result.rejectDial)
    }

    @Test fun doesNotClearNonterminalCommandEvenWhenNoCallIsCurrentlyTracked() {
        val result = DialGuard.evaluate(
            telecomInCall = true,
            authoritativeNoLiveCalls = true,
            hasActiveCommand = true,
            lastCallState = "dialing"
        )
        assertFalse(result.clearStaleTracking)
        assertTrue(result.rejectDial)
        assertEquals("telecom_in_call", result.reason)
    }
}
