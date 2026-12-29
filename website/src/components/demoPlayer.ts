// Envelope of each synthetic excerpt, sampled into 78 bars at authoring time.
const peaks: number[][] = [
  [4, 4, 14, 24, 25, 20, 21, 20, 22, 10, 31, 25, 31, 27, 25, 20, 21, 17, 13, 14, 17, 6, 41, 42, 40, 23, 26, 20, 29, 26, 8, 13, 27, 29, 13, 10, 23, 22, 20, 30, 30, 18, 7, 5, 5, 5, 5, 5, 5, 42, 42, 42, 27, 16, 15, 28, 31, 28, 30, 26, 12, 10, 20, 17, 42, 29, 8, 28, 18, 19, 14, 8, 7, 4, 4, 4, 4, 4],
  [4, 4, 20, 6, 42, 42, 32, 17, 19, 11, 6, 30, 40, 34, 41, 38, 26, 18, 19, 33, 29, 28, 38, 38, 29, 26, 13, 25, 25, 31, 31, 20, 16, 27, 22, 8, 7, 11, 9, 6, 4, 4, 4, 5, 42, 42, 37, 8, 27, 26, 11, 25, 32, 10, 34, 30, 12, 5, 5, 4, 31, 41, 42, 20, 31, 29, 21, 34, 27, 13, 10, 11, 7, 4, 4, 4, 4, 4],
  [4, 4, 4, 18, 31, 29, 20, 26, 40, 41, 32, 29, 16, 7, 25, 13, 27, 42, 35, 22, 14, 29, 32, 27, 27, 19, 12, 10, 7, 31, 29, 33, 23, 5, 13, 33, 40, 23, 13, 9, 14, 12, 12, 6, 5, 11, 22, 23, 25, 25, 33, 34, 24, 18, 13, 11, 8, 5, 30, 32, 21, 38, 36, 30, 22, 17, 27, 28, 22, 15, 6, 4, 4, 4, 4, 4, 4, 4],
  [4, 4, 15, 13, 35, 17, 14, 35, 18, 14, 16, 10, 6, 40, 37, 14, 4, 4, 4, 33, 35, 24, 28, 22, 26, 30, 26, 4, 4, 4, 4, 42, 35, 13, 28, 18, 27, 4, 7, 18, 17, 27, 26, 5, 21, 14, 7, 5, 9, 16, 14, 24, 22, 5, 4, 4, 14, 42, 36, 16, 15, 8, 7, 4, 33, 41, 6, 15, 15, 18, 18, 5, 4, 4, 4, 4, 4, 4],
];
const formatTime = (seconds: number) => `0:${String(Math.floor(seconds)).padStart(2, '0')}`;

interface Clip {
  index: number;
  audio: string;
  duration: number;
}

export function setupPlayer(demo: HTMLElement) {
  const player = demo.querySelector<HTMLElement>('.player')!;
  const audio = player.querySelector('audio')!;
  const button = player.querySelector('button')!;
  const message = demo.querySelector<HTMLElement>('[role="alert"]')!;
  const elapsed = player.querySelector('strong')!;
  const duration = player.querySelector('.duration')!;
  const wave = player.querySelector('.wave path')!;
  const fill = player.querySelector<SVGPathElement>('.wave .progress')!;
  let current: Clip | undefined;

  function updateProgress() {
    const total = audio.duration || current?.duration || 1;
    fill.style.clipPath = `inset(0 ${100 * (1 - audio.currentTime / total)}% 0 0)`;
    elapsed.textContent = formatTime(audio.currentTime);
  }

  function updateButton() {
    button.setAttribute('aria-label', audio.paused ? 'Play excerpt' : 'Pause excerpt');
    button.classList.toggle('playing', !audio.paused);
    if (audio.paused) button.removeAttribute('aria-busy');
  }

  button.addEventListener('click', async () => {
    if (!audio.paused) {
      audio.pause();
      return;
    }
    message.hidden = true;
    if (!current) return;
    if (!audio.hasAttribute('src') || audio.error) audio.src = current.audio;
    try {
      button.setAttribute('aria-busy', 'true');
      await audio.play();
    } catch (error) {
      // A pause or change of sample can cancel a pending play request.
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        audio.pause();
        message.hidden = false;
        updateButton();
      }
    }
  });

  audio.addEventListener('play', updateButton);
  audio.addEventListener('playing', () => button.removeAttribute('aria-busy'));
  audio.addEventListener('waiting', () => button.setAttribute('aria-busy', 'true'));
  audio.addEventListener('pause', updateButton);
  audio.addEventListener('timeupdate', updateProgress);
  audio.addEventListener('ended', () => { audio.currentTime = 0; });

  return {
    setClip(clip?: Clip) {
      if (current === clip) return;
      current = clip;
      if (audio.hasAttribute('src')) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
      player.hidden = !clip;
      message.hidden = true;
      if (!clip) return;
      updateButton();
      updateProgress();
      duration.textContent = formatTime(clip.duration);
      const bars = peaks[clip.index];
      const path = bars.map((height, i) => `M${i * 5 + 2.5} ${(48 - height) / 2}v${height}`).join('');
      wave.setAttribute('d', path);
      fill.setAttribute('d', path);
    },
  };
}
