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
    classList = { remove() {} };
    onclick?: () => void;
    append(...children: Element[]) { this.children.push(...children); }
    appendChild(child: Element) { this.children.push(child); }
    addEventListener() {}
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
