package com.voipvc.bridge

import java.text.Normalizer
import java.util.Locale

/** Matches common Peruvian carrier announcements without treating temporary states as invalid numbers. */
object VoicemailPhrases {
    private val voicemailPrefixes = listOf(
        "te has comunicado con",
        "se ha comunicado con",
        "hola deja tu mensaje",
        "debe dejar tu mensaje",
        "debe dejar su mensaje",
        "lo sentimos la persona",
        "bienvenido a la casilla de voz",
        "bienvenido a tu casilla de voz",
        "bienvenido al buzon de voz",
        "bienvenido a tu buzon de voz",
        "has llamado a la casilla de voz",
        "ha llamado a la casilla de voz",
        "ha llamado al buzon de voz",
        "ha ingresado a su casilla de voz",
        "ingreso a su casilla de voz"
    )

    // "Casilla de voz", "buzón de voz" and their common speech-recognition variants.
    private val explicitMailboxPattern = Regex(
        "\\b((buzon|buson|cajilla|casilla|correo) de (voz|vos|bos|mensajes)|casilla telefonica)\\b"
    )

    private val mailboxPattern = Regex(
        "\\b(buzon|buson|casilla|cajilla|correo de voz|contestador)\\b"
    )

    private val mailboxGreetingPattern = Regex(
        "\\b(bienvenido|bienvenida|ha llamado|has llamado|ha marcado|has marcado|se ha comunicado|te has comunicado|ha ingresado|ingreso|ingrese)\\b"
    )

    private val leaveMessagePattern = Regex(
        "\\b(deja|deje|dejar|graba|grabe|grabar|regraba|regrabe) (su |tu |un |el )?mensaje\\b"
    )

    private val afterTonePattern = Regex(
        "\\b(despues del (tono|bip|beep|pitido)|despues de la (senal|tonalidad)|luego del tono|tras el tono|tras la senal|al (escuchar|oir) (el tono|la senal))\\b"
    )

    // Personal greetings such as "no puedo atender, deja tu mensaje".
    private val personalUnavailablePattern = Regex(
        "\\b(no puedo (atender|contestar|responder)|no estoy disponible|no me encuentro disponible)\\b"
    )

    private val invalidNumberPatterns = listOf(
        Regex("\\b(el numero (que |al que )?(usted )?(ha |has )?marcado|el numero marcado).{0,48}\\b(no existe|no es valido|no es correcto|es incorrecto|es invalido)\\b"),
        Regex("\\b(numero|abonado|telefono) (marcado )?(inexistente|no existe|incorrecto|invalido)\\b"),
        Regex("\\b(la cantidad de digitos|el numero ingresado).{0,48}\\b(es incorrecta|no es correcta|es invalido|no es valido)\\b"),
        Regex("\\b(no corresponde a un numero|no pertenece a un numero asignado)\\b")
    )

    private val unavailablePatterns = listOf(
        Regex("\\b(el numero|el abonado|el telefono|la persona).{0,60}\\b(apagado|apagada|fuera de servicio|no se encuentra disponible|no esta disponible|no puede recibir llamadas|no responde|no contesta)\\b"),
        Regex("\\b(el equipo|el celular|el telefono).{0,48}\\b(se encuentra apagado|esta apagado|esta fuera del area de cobertura|fuera del area de cobertura)\\b"),
        Regex("\\b(intentelo mas tarde|vuelva a llamar mas tarde|llame mas tarde)\\b")
    )

    private val restrictedPatterns = listOf(
        Regex("\\b(la llamada|su llamada|el destino).{0,48}\\b(no puede ser completada|no puede completarse|no esta permitida|esta restringida|ha sido restringida)\\b"),
        Regex("\\b(este numero|el numero).{0,48}\\b(no recibe llamadas|no acepta llamadas|tiene restriccion de llamadas)\\b")
    )

    fun result(text: String): String? {
        val normalized = Normalizer.normalize(text.lowercase(Locale.ROOT), Normalizer.Form.NFD)
            .replace(Regex("\\p{M}+"), "")
            .replace(Regex("[^a-z0-9 ]"), " ")
            .replace(Regex("\\s+"), " ").trim()
        if (normalized.isBlank()) return null

        // Only clear, explicit non-existence/invalid-number wording is permanent.
        if (invalidNumberPatterns.any { it.containsMatchIn(normalized) }) return "numero_inexistente"

        // Voicemail is checked before temporary operator states: carriers often say
        // "apagado o fuera de servicio, deje su mensaje después del tono" when the
        // call actually landed in the mailbox.
        if (isVoicemail(normalized)) return "buzon_de_voz"

        if (Regex("\\b(sin servicio|fuera de servicio|esta suspendido|suspendida)\\b").containsMatchIn(normalized)) {
            return "sin_servicio"
        }
        if (restrictedPatterns.any { it.containsMatchIn(normalized) }) return "llamada_restringida"
        if (unavailablePatterns.any { it.containsMatchIn(normalized) } ||
            Regex("\\b(el numero|el abonado|el telefono).{0,52}\\b(esta ocupado|se encuentra ocupado|no se encuentra habilitado)\\b")
                .containsMatchIn(normalized)) return "no_disponible"
        return null
    }

    private fun isVoicemail(normalized: String): Boolean {
        // A short, strong operator prefix is enough for fast voicemail cut.
        if (voicemailPrefixes.any { normalized == it || normalized.startsWith("$it ") }) return true
        if (explicitMailboxPattern.containsMatchIn(normalized)) return true
        val mailbox = mailboxPattern.containsMatchIn(normalized)
        val greeting = mailboxGreetingPattern.containsMatchIn(normalized)
        val leaveMessage = leaveMessagePattern.containsMatchIn(normalized)
        val afterTone = afterTonePattern.containsMatchIn(normalized)
        val personalUnavailable = personalUnavailablePattern.containsMatchIn(normalized)
        return (mailbox && (leaveMessage || greeting || afterTone || normalized.contains("bienvenido"))) ||
            (leaveMessage && (afterTone || personalUnavailable))
    }

    fun matches(text: String): Boolean = result(text) != null
}
