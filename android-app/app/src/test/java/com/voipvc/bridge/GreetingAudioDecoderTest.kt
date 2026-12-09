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
}
