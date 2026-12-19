export const VIEWER_HTML_SCRIPT = `
        let db = { recordings: [], contacts: Object.create(null) };

        let selection = 0;
        let contact = null;

        function showSelection() {
            const rows = contact === null ? db.recordings : db.contacts[contact] || [];
            const q = document.getElementById('searchInput').value.toLowerCase();
            document.getElementById('currentContext').textContent = contact === null ? 'All Recordings' : contact;
            renderRecordings(q ? rows.filter(r => r.contactName?.toLowerCase().includes(q)
                || r.phoneNumber?.toLowerCase().includes(q)
                || r.fullTranscript?.some(t => t.text.toLowerCase().includes(q))) : rows);
        }

        async function handleFolderSelect(event) {
            const files = Array.from(event.target.files);
            const generation = ++selection;
            const player = document.getElementById('audioPlayer');
            player.pause();
            player.removeAttribute('src');
            player.load();
            document.getElementById('detailPanel').classList.add('hidden');
            document.getElementById('detailName').textContent = '';
            document.getElementById('detailMeta').textContent = '';
            document.getElementById('transcriptContainer').innerHTML = '';
            document.getElementById('searchInput').value = '';
            for (const row of db.recordings) if (row.audioUrl) URL.revokeObjectURL(row.audioUrl);
            contact = null;
            db = { recordings: [], contacts: Object.create(null) };
            renderContacts();
            showSelection();
            const next = { recordings: [], contacts: Object.create(null) };

            // Process files
            // Logic: Parse path "Contacts/Name/Year/Month/file"
            // We need to match .json files with audio files

            const jsonFiles = files.filter(f => f.name.endsWith('.json'));
            const audioFiles = files.filter(f => /\\.(m4a|mp3|wav|mp4|webm)$/i.test(f.name));

            const audioMap = new Map();
            audioFiles.forEach(f => audioMap.set(f.webkitRelativePath.split('.').slice(0, -1).join('.'), f));

            for (const jsonFile of jsonFiles) {
                try {
                    const text = await readFile(jsonFile);
                    if (generation !== selection) return;
                    const data = JSON.parse(text);
                    if (!data || !data.recordedAt) continue;

                    // Construct ID from path without extension
                    const basePath = jsonFile.webkitRelativePath.split('.').slice(0, -1).join('.');
                    const audioFile = audioMap.get(basePath);

                    const rec = { ...data, audioFile, audioUrl: null, path: jsonFile.webkitRelativePath };
                    next.recordings.push(rec);
                    const contactName = rec.contactName || rec.phoneNumber || 'Unknown';
                    if (!next.contacts[contactName]) next.contacts[contactName] = [];
                    next.contacts[contactName].push(rec);
                } catch (e) {
                    console.error('Error parsing', jsonFile.name, e);
                }
            }

            if (generation !== selection) return;
            db = next;
            for (const row of db.recordings) if (row.audioFile) row.audioUrl = URL.createObjectURL(row.audioFile);
            db.recordings.sort((a,b) => new Date(b.recordedAt) - new Date(a.recordedAt));
            renderContacts();
            showSelection();
        }

        function readFile(file) {
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = e => resolve(e.target.result);
                reader.onerror = reject;
                reader.readAsText(file);
            });
        }

        function renderContacts() {
            const list = document.getElementById('contactList');
            list.innerHTML = '';

            // All Button
            const allBtn = document.createElement('button');
            allBtn.className = 'w-full text-left px-3 py-2 rounded hover:bg-white/5 text-sm font-medium';
            allBtn.textContent = \`All Recordings (\${db.recordings.length})\`;
            allBtn.onclick = () => { contact = null; showSelection(); };
            list.appendChild(allBtn);

            Object.keys(db.contacts).sort().forEach(name => {
                const btn = document.createElement('button');
                btn.className = 'w-full text-left px-3 py-2 rounded hover:bg-white/5 text-sm truncate';
                btn.textContent = \`\${name} (\${db.contacts[name].length})\`;
                btn.onclick = () => {
                   contact = name;
                   showSelection();
                };
                list.appendChild(btn);
            });
        }

        function renderRecordings(recordings) {
            const list = document.getElementById('recordingList');
            list.innerHTML = '';
            document.getElementById('recordingCount').textContent = \`\${recordings.length} items\`;

            recordings.forEach(rec => {
                const el = document.createElement('div');
                el.className = 'p-4 rounded-lg bg-surface hover:bg-surface/80 border border-border cursor-pointer transition flex justify-between items-center';
                const date = new Date(rec.recordedAt).toLocaleString();
                const dur = formatDuration(rec.duration);

                const info = document.createElement('div');
                const name = document.createElement('div');
                name.className = 'font-medium text-accent';
                name.textContent = rec.contactName || rec.phoneNumber || 'Unknown';
                const recorded = document.createElement('div');
                recorded.className = 'text-xs text-gray-500';
                recorded.textContent = date;
                const duration = document.createElement('div');
                duration.className = 'text-sm font-mono text-gray-400';
                duration.textContent = rec.audioUrl ? dur : 'Audio unavailable';
                info.append(name, recorded);
                el.append(info, duration);
                el.onclick = () => openDetail(rec);
                list.appendChild(el);
            });
        }

        function openDetail(rec) {
            const panel = document.getElementById('detailPanel');
            panel.classList.remove('hidden');

            document.getElementById('detailName').textContent = rec.contactName || rec.phoneNumber;
            document.getElementById('detailMeta').textContent = new Date(rec.recordedAt).toLocaleString();

            const player = document.getElementById('audioPlayer');
            if (rec.audioUrl) player.src = rec.audioUrl;
            else {
                player.pause();
                player.removeAttribute('src');
                player.load();
                document.getElementById('detailMeta').textContent += ' · Audio unavailable';
            }

            const tContainer = document.getElementById('transcriptContainer');
            tContainer.innerHTML = '';

            if (rec.derivedContentStale?.summary || rec.summary) {
                const summary = document.createElement('p');
                summary.className = 'mb-4 text-gray-400';
                summary.textContent = rec.derivedContentStale?.summary ? 'Summary awaiting refresh after transcript corrections.' : rec.summary;
                tContainer.appendChild(summary);
            }
            if (Array.isArray(rec.fullTranscript) && rec.fullTranscript.length) {
                const speakers = Array.from(new Set(rec.fullTranscript.map(seg => seg.speakerId).filter(Boolean)));
                rec.fullTranscript.forEach(seg => {
                    const div = document.createElement('div');
                    div.className = 'mb-2 hover:bg-white/5 p-1 rounded cursor-pointer';
                    const label = document.createElement('span');
                    label.className = 'text-accent font-bold text-xs select-none';
                    const assigned = rec.speakerNames && Object.prototype.hasOwnProperty.call(rec.speakerNames, seg.speakerId) ? rec.speakerNames[seg.speakerId] : null;
                    label.textContent = '[' + (typeof assigned === 'string' && assigned ? assigned : seg.speakerId ? 'Speaker ' + (speakers.indexOf(seg.speakerId) + 1) : 'Unknown speaker') + '] ';
                    const text = document.createElement('span');
                    text.className = 'text-gray-300';
                    text.textContent = seg.text;
                    div.append(label, text);
                    div.onclick = () => {
                         const start = seg.start ?? seg.words?.[0]?.start;
                         if (rec.audioUrl && typeof start === 'number' && Number.isFinite(start) && start >= 0) {
                             player.currentTime = start;
                             player.play().catch(() => {});
                         }
                    };
                    tContainer.appendChild(div);
                });
            } else {
                const empty = document.createElement('div');
                empty.className = 'text-gray-500 italic';
                empty.textContent = 'No transcript available';
                tContainer.appendChild(empty);
            }
        }

        function formatDuration(sec) {
            const m = Math.floor(sec / 60);
            const s = Math.floor(sec % 60);
            return \`\${m}:\${s.toString().padStart(2, '0')}\`;
        }

        // Search
        document.getElementById('searchInput').addEventListener('input', showSelection);
`;
