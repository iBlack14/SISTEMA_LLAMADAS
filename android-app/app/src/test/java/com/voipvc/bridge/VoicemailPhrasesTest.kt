package com.voipvc.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class VoicemailPhrasesTest {
    @Test fun peruvianCarrierMailboxAnnouncementsAreVoicemail() {
        val phrases = listOf(
            "Hola, bienvenido a la casilla de voz de Claro. Después del tono, deje su mensaje.",
            "Usted ha llamado a la casilla de voz de Movistar. Por favor, deje su mensaje después de la señal.",
            "Te has comunicado con la casilla de voz de Entel. Deja tu mensaje después del tono.",
            "Bienvenido al buzón de voz. Grabe su mensaje después del tono.",
            "Ha ingresado a su casilla de voz. Después del bip, grabe su mensaje.",
            "Esta es la casilla de voz del número marcado. Hable después de la señal."
        )
        phrases.forEach { assertEquals(it, "buzon_de_voz", VoicemailPhrases.result(it)) }
    }

    @Test fun mailboxPartialAndSpeechVariantsAreRecognized() {
        listOf(
            "bienvenido a la casilla de voz",
            "hola te has comunicado con la casilla de voz de claro",
            "usted ha llamado a la casilla de voz",
            "bienvenido a la casilla de vos",
            "bienvenido a la cajilla de voz",
            "bienvenido a la casilla telefonica",
            "buzón de voz de movistar"
        ).forEach { assertEquals(it, "buzon_de_voz", VoicemailPhrases.result(it)) }
    }

    @Test fun unavailableAndApagadoGreetingsWithLeaveMessageAreVoicemail() {
        val phrases = listOf(
            "El número que usted ha llamado se encuentra apagado o fuera de servicio. Deje su mensaje después del tono.",
            "La persona a la que intenta llamar no se encuentra disponible. Después de la señal, deje su mensaje.",
            "El celular se encuentra apagado. Por favor, deje su mensaje después del tono.",
            "Lo sentimos, la persona no se encuentra disponible. Grabe su mensaje luego del tono."
        )
        phrases.forEach { assertEquals(it, "buzon_de_voz", VoicemailPhrases.result(it)) }
    }

    @Test fun personalGreetingWithLeaveMessageIsVoicemail() {
        val phrases = listOf(
            "Hola, en este momento no puedo atender tu llamada. Por favor, deja tu mensaje después de la señal.",
            "No puedo contestar ahora, deja tu mensaje.",
            "No estoy disponible en este momento, grabe su mensaje."
        )
        phrases.forEach { assertEquals(it, "buzon_de_voz", VoicemailPhrases.result(it)) }
    }

    @Test fun temporaryOperatorAnnouncementsWithoutMailboxStayTemporary() {
        assertEquals(
            "sin_servicio",
            VoicemailPhrases.result("El teléfono se encuentra fuera de servicio temporalmente")
        )
        assertEquals(
            "no_disponible",
            VoicemailPhrases.result("El abonado que usted llama no se encuentra disponible, inténtelo más tarde")
        )
        assertEquals(
            "no_disponible",
            VoicemailPhrases.result("El número al que usted llama se encuentra apagado o fuera del área de cobertura")
        )
        assertEquals(
            "numero_inexistente",
            VoicemailPhrases.result("El número que usted ha marcado no existe")
        )
        assertNull(VoicemailPhrases.result("Hola, buenas tardes, ¿con quién hablo?"))
    }

    @Test fun unrelatedConversationDoesNotTriggerVoicemail() {
        assertNull(VoicemailPhrases.result("¿Desea dejar su mensaje con la secretaria?"))
        assertNull(VoicemailPhrases.result("La secretaria no se encuentra disponible, puede dejar su mensaje con ella."))
    }
}
