import 'virtual:uno.css';
import { render } from '@solidjs/web';
import App from './App';
import { RegistryProvider } from './lib/atom-solid';
import { removeUndeclaredStorage } from './lib/storage-names';

// The boot splash's orb fades in (`boot-orb-in` in the stylesheet), and on a
// warm cache Solid mounts before that fade is over. Read before rendering,
// while the shell's orb is still the one on screen.
const bootFade = document.getElementById('boot-splash-orb')?.getAnimations()[0];

// One atom registry for the whole app: the device-events recovery loop and the
// state it publishes are atoms, and they must be the same atoms everything
// reads. `defaultIdleTTL` only affects atoms that are not kept alive.
render(
  () => (
    <RegistryProvider>
      <App />
    </RegistryProvider>
  ),
  document.body,
);

// A fade still running carries on, on Solid's orb, from the frame it had
// reached: the same keyframes and timing, at the same current time. Swapping
// a half-faded disc for one drawn at full strength showed as a pop.
const splashOrb = document.querySelector<HTMLElement>('#splash-screen > .orb-rest');
if (
  bootFade?.playState === 'running' &&
  bootFade.effect instanceof KeyframeEffect &&
  splashOrb !== null
) {
  const effect = new KeyframeEffect(bootFade.effect);
  effect.target = splashOrb;
  const carried = new Animation(effect, document.timeline);
  carried.currentTime = bootFade.currentTime;
  carried.play();
}

// The shell's boot splash has done its job the moment Solid's own splash is in
// the DOM. Removed after `render` rather than on a later edge because the two
// are laid out identically: anything that lets both exist across a paint shows
// the wordmark twice, and anything later leaves a static disc sitting over the
// live orb.
document.getElementById('boot-splash')?.remove();

// Once per page load, after the first render, so it never delays the first frame.
void removeUndeclaredStorage();
