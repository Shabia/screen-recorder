// Turns speech into words with times, using the speech recognition built into macOS.
// Everything happens on this Mac. Usage: Transcribe <file.wav>...
// Prints one JSON line per file: {"file": n, "words": [{"text", "start", "end"}]}
import AVFoundation
import Speech

struct Word: Encodable { let text: String; let start: Double; let end: Double }
struct Line: Encodable { let file: Int; let words: [Word] }

func stop(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

@available(macOS 26.0, *)
func words(in path: String, language: Locale) async throws -> [Word] {
    let transcriber = SpeechTranscriber(locale: language, transcriptionOptions: [], reportingOptions: [], attributeOptions: [.audioTimeRange])
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let reader = Task {
        var found: [Word] = []
        for try await result in transcriber.results {
            for run in result.text.runs {
                let text = String(result.text[run.range].characters).trimmingCharacters(in: .whitespaces)
                guard !text.isEmpty, let time = run.audioTimeRange else { continue }
                found.append(Word(text: text, start: time.start.seconds, end: time.end.seconds))
            }
        }
        return found
    }
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    if let last = try await analyzer.analyzeSequence(from: file) {
        try await analyzer.finalizeAndFinish(through: last)
    } else {
        await analyzer.cancelAndFinishNow()
    }
    return try await reader.value
}

@main
struct Main {
    static func main() async {
        guard #available(macOS 26.0, *) else { stop("Finding filler words needs macOS 26 or newer.") }
        // The filler words are English, so use the Mac's own kind of English where possible.
        let own = Locale.current
        let english = own.language.languageCode?.identifier == "en" ? own : Locale(identifier: "en_GB")
        do {
            guard let language = await SpeechTranscriber.supportedLocale(equivalentTo: english) else {
                stop("Speech recognition is not available on this Mac.")
            }
            try await AssetInventory.reserve(locale: language)
            let check = SpeechTranscriber(locale: language, preset: .transcription)
            // Apple's speech model is usually on the Mac already. If not, macOS fetches it here, once.
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [check]) {
                try await request.downloadAndInstall()
            }
            let files = Array(CommandLine.arguments.dropFirst())
            // A few at a time: short clips finish much sooner this way.
            try await withThrowingTaskGroup(of: Line.self) { group in
                var next = 0
                func add() {
                    guard next < files.count else { return }
                    let n = next
                    next += 1
                    group.addTask { Line(file: n, words: try await words(in: files[n], language: language)) }
                }
                for _ in 0..<4 { add() }
                while let line = try await group.next() {
                    print(String(decoding: try JSONEncoder().encode(line), as: UTF8.self))
                    fflush(stdout)
                    add()
                }
            }
        } catch {
            stop("Speech recognition stopped: \(error.localizedDescription)")
        }
    }
}
