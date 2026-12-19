import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { VIEWER_HTML_SCRIPT } from './export-viewer-template-script';

class Element {
    children: Element[] = [];
    textContent = '';
    className = '';
    currentTime = 0;
    src = '';
    value = '';
    classList = { remove() {}, add() {} };
    pause() {}
    load() {}
    removeAttribute() { this.src = ''; }
    oninput?: () => void;
    onclick?: () => void;
    append(...children: Element[]) { this.children.push(...children); }
    appendChild(child: Element) { this.children.push(child); }
    addEventListener(event: string, listener: () => void) { if (event === 'input') this.oninput = listener; }
    play() { return Promise.resolve(); }
    set innerHTML(value: string) { assert.equal(value, '', 'Export data must never enter innerHTML'); this.children = []; }
    content(): string { return this.textContent + this.children.map(child => child.content()).join(''); }
}

test('offline viewer treats contact, speaker and transcript HTML as literal text and hides stale summaries', () => {
    const elements = new Map<string, Element>();
    const document = { createElement: () => new Element(), getElementById(id: string) {
        if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id)!;
    } };
    const context: Record<string, unknown> = { document, console };
    runInNewContext(VIEWER_HTML_SCRIPT, context);
    const recording = { contactName: '<img src=x onerror=alert(1)>', phoneNumber: 'synthetic', duration: 1, recordedAt: '2030-01-01T00:00:00Z',
        speakerNames: { s: '<script>speaker</script>' }, summary: 'Private obsolete summary', derivedContentStale: { summary: true },
        fullTranscript: [{ speakerId: 's', text: '<svg onload=alert(2)>Corrected text', start: 12, words: [], source: { text: 'Private original text' } }], audioUrl: 'blob:synthetic' };
    (context.renderRecordings as (rows: unknown[]) => void)([recording]);
    assert.ok(document.getElementById('recordingList').content().includes(recording.contactName));
    (context.openDetail as (row: unknown) => void)(recording);
    const transcript = document.getElementById('transcriptContainer');
    assert.ok(transcript.content().includes(recording.fullTranscript[0].text));
    assert.ok(transcript.content().includes(recording.speakerNames.s));
    assert.ok(transcript.content().includes('Summary awaiting refresh'));
    assert.equal(transcript.content().includes('Private obsolete summary'), false);
    assert.equal(transcript.content().includes('Private original text'), false);
    transcript.children.at(-1)!.onclick!();
    assert.equal(document.getElementById('audioPlayer').currentTime, 12);
});

test('offline folder loads isolate requests, include mixed formats and search only the active contact', async () => {
    const elements = new Map<string, Element>();
    const document = { createElement: () => new Element(), getElementById(id: string) {
        if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id)!;
    } };
    const released: string[] = [];
    let finish: () => void = () => {};
    class FileReader {
        onload!: (event: unknown) => void;
        readAsText(file: { label: string }) {
            const done = () => this.onload({ target: { result: JSON.stringify({ recordedAt: '2026-12-19', duration: 1, contactName: file.label }) } });
            if (file.label === 'Delayed') finish = done;
            else done();
        }
    }
    const context = { document, console, FileReader, URL: { createObjectURL: (file: { name: string }) => file.name, revokeObjectURL: (url: string) => released.push(url) } };
    runInNewContext(VIEWER_HTML_SCRIPT, context);
    const select = (files: string[]) => (context as unknown as { handleFolderSelect(event: unknown): Promise<void> }).handleFolderSelect({
        target: { files: files.map(name => ({ name, label: name.split('.')[0], webkitRelativePath: 'Contacts/' + name })) },
    });
    const slow = select(['Delayed.json', 'Delayed.wav']);
    await select(['Sam.json', 'Sam.WAV', 'Alex.json', 'Alex.mp4', 'Pat.json', 'Pat.webm', 'Kim.json']);
    finish();
    await slow;
    const list = document.getElementById('recordingList');
    assert.equal(list.children.length, 4);
    assert.equal(list.children.filter(row => row.content().includes('Audio unavailable')).length, 1);
    list.children[0].onclick!();
    document.getElementById('contactList').children[1].onclick!();
    const search = document.getElementById('searchInput');
    search.value = 'Sam';
    search.oninput!();
    assert.equal(list.children.length, 0);
    document.getElementById('contactList').children[0].onclick!();
    assert.equal(list.children.length, 1);
    await select(['Other.json']);
    assert.equal(released.length, 3);
    assert.equal(search.value, '');
    assert.equal(document.getElementById('audioPlayer').src, '');
    assert.equal(document.getElementById('detailName').textContent, '');
});
