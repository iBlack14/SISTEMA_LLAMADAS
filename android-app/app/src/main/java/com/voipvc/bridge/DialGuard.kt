package com.voipvc.bridge

data class DialGuardResult(
    val clearStaleTracking: Boolean,
    val rejectDial: Boolean,
    val reason: String
)

object DialGuard {
    private val terminalStates = setOf("idle", "ended", "failed")

    fun evaluate(
        telecomInCall: Boolean,
        authoritativeNoLiveCalls: Boolean?,
        hasActiveCommand: Boolean,
        lastCallState: String
    ): DialGuardResult {
        val staleTerminalCommand = hasActiveCommand && lastCallState in terminalStates
        // TelecomManager can briefly retain an in-call flag after its InCallService
        // has authoritatively removed every call. Only clear this when the old
        // campaign command is already terminal; otherwise keep the safety guard.
        val staleTelecomFlag = telecomInCall &&
            authoritativeNoLiveCalls == true &&
            staleTerminalCommand
        val clearStaleTracking = staleTerminalCommand && (!telecomInCall || staleTelecomFlag)
        val effectiveTelecomInCall = telecomInCall && !staleTelecomFlag
        val remainingActiveCommand = hasActiveCommand && !clearStaleTracking
        val rejectDial = effectiveTelecomInCall || remainingActiveCommand
        val reason = when {
            effectiveTelecomInCall -> "telecom_in_call"
            remainingActiveCommand -> "stale_command_active"
            else -> ""
        }
        return DialGuardResult(clearStaleTracking, rejectDial, reason)
    }
}
