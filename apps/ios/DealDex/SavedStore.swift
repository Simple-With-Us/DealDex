import Foundation

@MainActor
class SavedStore: ObservableObject {
    @Published var items: [SavedAppraisal] = []

    private let key = "dealdex_saved_appraisals"

    init() {
        load()
    }

    func load() {
        guard let data = UserDefaults.standard.data(forKey: key),
              let decoded = try? JSONDecoder().decode([SavedAppraisal].self, from: data) else {
            return
        }
        self.items = decoded
    }

    func save(item: SavedAppraisal) {
        if let idx = items.firstIndex(where: { $0.id == item.id }) {
            items[idx] = item
        } else {
            items.insert(item, at: 0)
        }
        persist()
        let token = DeskStore.token
        let origin = DeskStore.origin
        if !token.isEmpty {
            Task { await AccountApi.saveRemoteAppraisal(origin: origin, token: token, item: item) }
        }
    }

    func delete(id: String) {
        items.removeAll { $0.id == id }
        persist()
        let token = DeskStore.token
        let origin = DeskStore.origin
        if !token.isEmpty {
            Task { await AccountApi.deleteRemoteAppraisal(origin: origin, token: token, id: id) }
        }
    }

    func contains(cardId: String, listingTitle: String) -> String? {
        items.first { $0.cardId == cardId && $0.listingTitle == listingTitle }?.id
    }

    func updateStatus(id: String, status: String) {
        if let idx = items.firstIndex(where: { $0.id == id }) {
            items[idx].status = status
            persist()
        }
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(items) {
            UserDefaults.standard.set(data, forKey: key)
        }
    }
}
