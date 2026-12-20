package me.grok.dealdex.data

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

object AccountApi {
    private val http = OkHttpClient.Builder()
        .applySentryTracing()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .build()
    private val json = "application/json; charset=utf-8".toMediaType()

    data class Session(val token: String, val email: String)
    data class Keys(val justTcg: String, val priceCharting: String, val pokemonTcg: String)

    private fun post(url: String, body: String, token: String? = null): Pair<Int, String> {
        val b = Request.Builder().url(url).post(body.toRequestBody(json))
            .header("Accept", "application/json")
            .header("User-Agent", "DealDex/1.0 (android)")
        if (!token.isNullOrBlank()) b.header("Authorization", "Bearer $token")
        http.newCall(b.build()).execute().use { res ->
            return res.code to (res.body?.string().orEmpty())
        }
    }

    private fun get(url: String, token: String): Pair<Int, String> {
        val req = Request.Builder().url(url).get()
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $token")
            .header("User-Agent", "DealDex/1.0 (android)")
            .build()
        http.newCall(req).execute().use { res ->
            return res.code to (res.body?.string().orEmpty())
        }
    }

    // `signIn(email, password)` used to live here.  It POSTed credentials to
    // /api/native/session, which the server has answered with 410 Gone since
    // email/password sign-in was removed.  Nothing called it.  Sign-in goes
    // through NativeAuth (Google/Apple/X + PKCE code exchange).

    fun pullKeys(origin: String, token: String): Keys {
        val (code, raw) = get("$origin/api/native/keys", token)
        if (code == 401) throw RuntimeException("Session expired. Sign in again.")
        if (code >= 400) throw RuntimeException("Could not load keys ($code)")
        val o = JSONObject(raw.ifBlank { "{}" })
        return Keys(o.optString("justtcg"), o.optString("pricecharting"), o.optString("pokemontcg"))
    }

    fun pushKeys(origin: String, token: String, keys: DeskKeys) {
        val payload = JSONObject()
            .put("justtcg", keys.justTcg)
            .put("pricecharting", keys.priceCharting)
            .put("pokemontcg", keys.pokemonTcg)
            .toString()
        val (code, raw) = post("$origin/api/native/keys", payload, token)
        if (code >= 400) {
            val err = JSONObject(raw.ifBlank { "{}" }).optString("error", "Push failed ($code)")
            throw RuntimeException(err)
        }
    }

    data class EbayStatus(val connected: Boolean, val username: String?)

    private fun put(url: String, body: String, token: String): Pair<Int, String> {
        val req = Request.Builder().url(url).put(body.toRequestBody(json))
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $token")
            .header("User-Agent", "DealDex/1.0 (android)")
            .build()
        http.newCall(req).execute().use { res ->
            return res.code to (res.body?.string().orEmpty())
        }
    }

    private fun delete(url: String, token: String): Pair<Int, String> {
        val req = Request.Builder().url(url).delete()
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $token")
            .header("User-Agent", "DealDex/1.0 (android)")
            .build()
        http.newCall(req).execute().use { res ->
            return res.code to (res.body?.string().orEmpty())
        }
    }

    fun fetchEbayStatus(origin: String, token: String): EbayStatus {
        if (token.isBlank()) return EbayStatus(false, null)
        val (code, raw) = get("$origin/api/settings", token)
        if (code == 401) throw RuntimeException("Session expired.  Sign in again.")
        if (code >= 400) throw RuntimeException("Could not check eBay status ($code)")
        val o = JSONObject(raw.ifBlank { "{}" })
        val user = if (o.isNull("ebay_username")) null else o.optString("ebay_username").ifBlank { null }
        return EbayStatus(o.optBoolean("ebay_connected", false), user)
    }

    fun disconnectEbay(origin: String, token: String) {
        if (token.isBlank()) return
        val (code, _) = delete("$origin/api/settings", token)
        if (code >= 400) throw RuntimeException("Could not disconnect eBay ($code)")
    }

    fun syncAlertRule(origin: String, token: String, rule: AlertRule, sources: Collection<String>) {
        if (token.isBlank()) return
        val payload = JSONObject()
            .put("id", rule.id)
            .put("enabled", rule.enabled)
            .put("name", rule.name)
            .put("keyword", rule.keyword)
            .put("marketplaces", org.json.JSONArray(sources.toList()))
            .put("verdicts", org.json.JSONArray(rule.verdicts))
            .put("condition", "any")
            .put("channels", JSONObject()
                .put("native", true)
                .put("email", false)
                .put("sms", false)
                .put("pushover", rule.channels.pushoverToggle))
            .put("pushoverUser", rule.channels.pushoverUser)
            .put("pushoverToken", rule.channels.pushoverToken)
            .put("autoBuy", JSONObject()
                .put("enabled", rule.autoBuy.enabled)
                .put("dryRun", rule.autoBuy.dryRun)
                .put("maxPriceCents", rule.autoBuy.maxPriceCents)
                .put("minSpread", rule.autoBuy.minSpread)
                .put("maxMonthlyCents", rule.autoBuy.maxMonthlyCents)
                .put("maxDailyCents", rule.autoBuy.maxDailyCents)
                .put("coolHours", rule.autoBuy.coolHours)
                .put("marketplace", "ebay"))
        if (rule.minSpread != null) payload.put("minSpread", rule.minSpread)
        if (rule.maxPrice != null) payload.put("maxPrice", rule.maxPrice)
        runCatching { put("$origin/api/native/alerts", payload.toString(), token) }
    }

    fun saveRemoteAppraisal(origin: String, token: String, item: SavedAppraisal) {
        if (token.isBlank()) return
        val payload = JSONObject()
            .put("id", item.id)
            .put("marketplace", item.marketplace)
            .put("listingTitle", item.listingTitle)
            .put("listingPrice", item.listingPrice)
            .put("listingUrl", item.listingUrl)
            .put("shipping", item.shipping)
            .put("condition", item.condition)
            .put("grade", item.grade)
            .put("cardId", item.cardId)
            .put("cardName", item.cardName)
            .put("setName", item.setName)
            .put("allIn", item.listingPrice + item.shipping)
            .put("verdict", item.verdict)
        if (item.marketPrice != null) payload.put("marketPrice", item.marketPrice)
        if (item.spread != null) payload.put("spread", item.spread)
        runCatching { post("$origin/api/native/saved", payload.toString(), token) }
    }

    fun deleteRemoteAppraisal(origin: String, token: String, id: String) {
        if (token.isBlank()) return
        val enc = java.net.URLEncoder.encode(id, "UTF-8")
        runCatching { delete("$origin/api/native/saved?id=$enc", token) }
    }

    fun sendPushover(userKey: String, apiToken: String, title: String, message: String, url: String) {
        if (userKey.isBlank() || apiToken.isBlank()) return
        val form = okhttp3.FormBody.Builder()
            .add("token", apiToken)
            .add("user", userKey)
            .add("title", title)
            .add("message", message)
            .add("url", url)
            .add("url_title", "Open listing")
            .build()
        val req = Request.Builder()
            .url("https://api.pushover.net/1/messages.json")
            .post(form)
            .build()
        runCatching { http.newCall(req).execute().use { } }
    }
}
