package com.getcallery.mobile.ui

import com.getcallery.mobile.api.CalleryApi
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class LibraryQueryTest {
    @Test
    fun keywordFiltersAndPagingSurviveANewCallArriving() = runTest {
        val engine = MockEngine { request ->
            val query = request.url.parameters
            assertEquals("/api/v1/recordings", request.url.encodedPath)
            assertEquals("2026-05-01", query["startDate"])
            assertEquals(query["startDate"], query["endDate"])
            assertEquals("release", query["search"])
            assertEquals("archived", query["archiveState"])
            assertEquals("true", query["isStarred"])
            assertEquals(listOf("sample", "priority"), query.getAll("tags"))
            assertEquals("longest", query["sort"])
            assertEquals("true", query["needsTranscription"])
            val page = requireNotNull(query["page"]).toInt()
            val ids = if (page == 1) listOf(1, 2) else listOf(2, 3)
            val rows = ids.joinToString(",") { id ->
                """{"id":"$id","fileSize":128,"fileName":"fixture.wav","recordedAt":"2026-05-01T12:00:00Z"}"""
            }
            respond("""{"data":{"recordings":[$rows],"totalCount":4,"totalPages":2,"page":$page}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, "https://instance.example") { "synthetic" }
            val filters = LibraryQuery(term = " release ", starred = true, archived = true,
                tags = listOf("sample", "priority"), startDate = "2026-05-01", endDate = "2026-05-01",
                sort = "longest", needsTranscription = true)
            val first = filters.fetch(api)
            assertTrue(first.hasMore)
            val second = filters.fetch(api, first)
            assertFalse(second.hasMore)
            assertEquals(listOf("1", "2", "3"), second.recordings.map { it.id })
        }
    }

    @Test
    fun searchKeepsRankingAndReadsTimedTranscriptFragments() = runTest {
        val engine = MockEngine { request ->
            when (request.url.encodedPath) {
                "/api/v1/recordings/search" -> {
                    val body = request.body.toByteArray().decodeToString()
                    assertTrue(""""query":"Friday"""" in body)
                    assertTrue(""""contactId":"fixture"""" in body)
                    val next = """"page":2""" in body
                    assertEquals(next, """"expectedMode":"vector"""" in body)
                    respond("""{"data":{"recordings":[],"page":${if (next) 2 else 1},
                        "totalCount":0,"mode":"vector","hasMore":${!next}}}""")
                }
                "/api/v1/recordings/fixture/transcript" -> respond(
                    """{"data":{"recordingId":"fixture","revision":"v1","segments":[
                       {"segmentIndex":0,"text":"Friday","start":8.2}],"totalSegments":1}}"""
                )
                else -> error("Unexpected endpoint")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, "https://instance.example") { "synthetic" }
            val query = LibraryQuery("Friday", byMeaning = true, contact = "fixture")
            assertFalse(query.fetch(api, query.fetch(api)).hasMore)
            val part = api.transcript("fixture").segments.single()
            assertEquals(8.2, part.start)
            assertEquals(6, part.to)
        }
    }
}
