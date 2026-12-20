import Foundation

enum AccountApi {
    struct Session { var token: String; var email: String }
    struct Keys { var justTcg: String; var priceCharting: String; var pokemonTcg: String }

    static func origin(_ raw: String) -> String {
        NativeAuth.normalized(raw)
    }

    // `signIn(email:password:)` used to live here.  It POSTed credentials to
    // /api/native/session, which the server has answered with 410 Gone since
    // email/password sign-in was removed.  Nothing called it.  Sign-in goes
    // through NativeAuth (Google/Apple/X + PKCE code exchange).

    static func pullKeys(origin: String, token: String) async throws -> Keys {
        var req = URLRequest(url: URL(string: "\(origin)/api/native/keys")!)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("DealDex/1.0 (ios)", forHTTPHeaderField: "User-Agent")
        let (data, res) = try await URLSession.shared.data(for: req)
        let code = (res as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 {
            throw NSError(domain: "DealDex", code: 401, userInfo: [NSLocalizedDescriptionKey: "Session expired. Sign in again."])
        }
        if code >= 400 {
            throw NSError(domain: "DealDex", code: code, userInfo: [NSLocalizedDescriptionKey: "Could not load keys."])
        }
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return Keys(
            justTcg: json["justtcg"] as? String ?? "",
            priceCharting: json["pricecharting"] as? String ?? "",
            pokemonTcg: json["pokemontcg"] as? String ?? ""
        )
    }

    static func pushKeys(origin: String, token: String, keys: DeskKeys) async throws {
        var req = URLRequest(url: URL(string: "\(origin)/api/native/keys")!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("DealDex/1.0 (ios)", forHTTPHeaderField: "User-Agent")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "justtcg": keys.justTcg,
            "pricecharting": keys.priceCharting,
            "pokemontcg": keys.pokemonTcg,
        ])
        let (_, res) = try await URLSession.shared.data(for: req)
        let code = (res as? HTTPURLResponse)?.statusCode ?? 0
        if code >= 400 {
            throw NSError(domain: "DealDex", code: code, userInfo: [NSLocalizedDescriptionKey: "Website unreachable. Keys stay on this phone."])
        }
    }

    struct EbayStatus {
        var connected: Bool
        var username: String?
    }

    static func fetchEbayStatus(origin: String, token: String) async throws -> EbayStatus {
        guard !token.isEmpty, let url = URL(string: "\(origin)/api/settings") else {
            return EbayStatus(connected: false, username: nil)
        }
        var req = URLRequest(url: url)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("DealDex/1.0 (ios)", forHTTPHeaderField: "User-Agent")
        let (data, res) = try await URLSession.shared.data(for: req)
        let code = (res as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 {
            throw NSError(domain: "DealDex", code: 401, userInfo: [NSLocalizedDescriptionKey: "Session expired.  Sign in again."])
        }
        guard code >= 200 && code < 300 else {
            throw NSError(domain: "DealDex", code: code, userInfo: [NSLocalizedDescriptionKey: "Could not check eBay status."])
        }
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return EbayStatus(
            connected: json["ebay_connected"] as? Bool ?? false,
            username: json["ebay_username"] as? String
        )
    }

    static func disconnectEbay(origin: String, token: String) async throws {
        guard !token.isEmpty, let url = URL(string: "\(origin)/api/settings") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "DELETE"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("DealDex/1.0 (ios)", forHTTPHeaderField: "User-Agent")
        let (_, res) = try await URLSession.shared.data(for: req)
        let code = (res as? HTTPURLResponse)?.statusCode ?? 0
        if code >= 400 {
            throw NSError(domain: "DealDex", code: code, userInfo: [NSLocalizedDescriptionKey: "Could not disconnect eBay."])
        }
    }

    static func syncAlertRule(origin: String, token: String, rule: AlertRule, sources: Set<String>) async {
        guard !token.isEmpty, let url = URL(string: "\(origin)/api/native/alerts") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "PUT"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("DealDex/1.0 (ios)", forHTTPHeaderField: "User-Agent")
        var payload: [String: Any] = [
            "id": rule.id,
            "enabled": rule.enabled,
            "name": rule.name,
            "keyword": rule.keyword,
            "marketplaces": Array(sources),
            "verdicts": ["steal", "good"],
            "condition": "any",
            "channels": [
                "native": true,
                "email": false,
                "sms": false,
                "pushover": rule.channels.pushoverToggle,
            ],
            "pushoverUser": rule.channels.pushoverUser,
            "pushoverToken": rule.channels.pushoverToken,
            "autoBuy": [
                "enabled": rule.autoBuy.enabled,
                "dryRun": rule.autoBuy.dryRun,
                "maxPriceCents": rule.autoBuy.maxPriceCents,
                "minSpread": rule.autoBuy.minSpread,
                "maxMonthlyCents": rule.autoBuy.maxMonthlyCents,
                "maxDailyCents": rule.autoBuy.maxDailyCents,
                "coolHours": rule.autoBuy.coolHours,
                "marketplace": "ebay",
            ],
        ]
        if let v = rule.minSpread { payload["minSpread"] = v }
        if let v = rule.maxPrice { payload["maxPrice"] = v }
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        _ = try? await URLSession.shared.data(for: req)
    }

    static func saveRemoteAppraisal(origin: String, token: String, item: SavedAppraisal) async {
        guard !token.isEmpty, let url = URL(string: "\(origin)/api/native/saved") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("DealDex/1.0 (ios)", forHTTPHeaderField: "User-Agent")
        var payload: [String: Any] = [
            "id": item.id,
            "marketplace": item.marketplace,
            "listingTitle": item.listingTitle,
            "listingPrice": item.listingPrice,
            "shipping": item.shipping ?? 0,
            "condition": item.condition,
            "grade": item.grade,
            "cardId": item.cardId,
            "cardName": item.cardName,
            "setName": item.setName,
            "allIn": item.listingPrice + (item.shipping ?? 0),
            "verdict": item.verdict,
        ]
        if let u = item.listingUrl, !u.isEmpty { payload["listingUrl"] = u }
        if let v = item.marketPrice { payload["marketPrice"] = v }
        if let v = item.spread { payload["spread"] = v }
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        _ = try? await URLSession.shared.data(for: req)
    }

    static func deleteRemoteAppraisal(origin: String, token: String, id: String) async {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? id
        guard !token.isEmpty, let url = URL(string: "\(origin)/api/native/saved?id=\(encoded)") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "DELETE"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("DealDex/1.0 (ios)", forHTTPHeaderField: "User-Agent")
        _ = try? await URLSession.shared.data(for: req)
    }
}
