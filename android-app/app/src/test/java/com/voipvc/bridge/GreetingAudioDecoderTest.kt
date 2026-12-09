package com.voipvc.bridge

import org.junit.Assert.assertEquals
import org.junit.Test

class GreetingAudioDecoderTest {
    @Test
    fun keepsSupportedUploadedAudioExtensions() {
        assertEquals("ogg", GreetingAudioDecoder.audioFileExtension("saludo.ogg"))
        assertEquals("m4a", GreetingAudioDecoder.audioFileExtension("saludo.M4A"))
        assertEquals("wav", GreetingAudioDecoder.audioFileExtension("saludo.wav"))
    }

    @Test
    fun fallsBackToMp3ForMissingOrUnsupportedExtension() {
        assertEquals("mp3", GreetingAudioDecoder.audioFileExtension("saludo"))
        assertEquals("mp3", GreetingAudioDecoder.audioFileExtension("saludo.webm"))
    }

    @Test
    fun reportsTheFailedTrackAndDownloadReason() {
        assertEquals(
            "Mañana: HTTP 401; Noche: el archivo descargado no coincide con su checksum",
            GreetingAudioDecoder.greetingDownloadDetail(
                mapOf("morning" to "failed_http_401", "afternoon" to "downloaded", "night" to "failed_sha")
            )
        )
    }

    @Test
    fun reportsSuccessfulSynchronization() {
        assertEquals(
            "sincronizado",
            GreetingAudioDecoder.greetingDownloadDetail(mapOf("morning" to "cached", "night" to "downloaded"))
        )
    }

    @Test
    fun reportsWhenAndroidCannotDecodeDownloadedAudio() {
        assertEquals(
            "Mañana: audio descargado, pero Android no lo puede decodificar (MediaCodec:unsupported)",
            GreetingAudioDecoder.greetingDownloadDetail(
                mapOf("morning" to "failed_decode:MediaCodec:unsupported")
            )
        )
    }
}
