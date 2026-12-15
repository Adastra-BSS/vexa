/**
 * The logo camera switch as the join flows read it, and the camera step of the Google Meet lobby
 * and the Teams pre-join screen.
 *
 * The bot installs a camera that shows a still logo (BOT_LOGO_CAMERA, the bot service's
 * logo-camera.ts) for exactly the platforms listed here, and each of those join flows must then
 * leave the camera on instead of turning it off. The two have to agree: a camera installed where
 * the join turns it off shows nothing, and a join that leaves the camera on where none is
 * installed changes nothing either, but a platform in neither list must behave as it always did.
 *
 * The Meet and Teams pages are stand-ins with only what each step touches: finding the camera
 * control, reading its state (Meet's aria-label, the Teams switch's checked state), clicking it.
 * No browser, no live meeting.
 *
 * Run: npx tsx src/shared/logo-camera.test.ts
 */
import { LOGO_CAMERA_PLATFORMS, keepsCameraOnForLogo, logoCameraEnabled } from './logo-camera';
import { settleMeetLobbyCamera } from '../googlemeet/join';
import { settleTeamsPrejoinCamera } from '../msteams/join';
import { googleCameraButtonSelectors } from '../googlemeet/selectors';

let failed = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` - ${detail}`}`);
  if (!cond) failed++;
};

const ON = { BOT_LOGO_CAMERA: 'true' };

console.log('switch');
check('unset is off', !logoCameraEnabled({}));
check('"true" is on', logoCameraEnabled(ON));
check('" TRUE " is on', logoCameraEnabled({ BOT_LOGO_CAMERA: ' TRUE ' }));
check('"1" is off: only true turns it on', !logoCameraEnabled({ BOT_LOGO_CAMERA: '1' }));
check('Teams and Meet are the platforms with a logo camera', [...LOGO_CAMERA_PLATFORMS].sort().join(',') === 'google_meet,teams');
check('Teams keeps its camera on when the switch is on', keepsCameraOnForLogo('teams', ON));
check('Meet keeps its camera on when the switch is on', keepsCameraOnForLogo('google_meet', ON));
check('Zoom never does', !keepsCameraOnForLogo('zoom', ON));
check('Jitsi never does', !keepsCameraOnForLogo('jitsi', ON));
check('nothing does with the switch off', !keepsCameraOnForLogo('teams', {}) && !keepsCameraOnForLogo('google_meet', {}));

/**
 * A Meet lobby whose camera control carries this aria-label, or none when the label is null.
 * Its click flips the label between "Turn on camera" and "Turn off camera", unless it is stuck.
 */
function lobby(cameraLabel: string | null, stuck = false): { page: any; clicks: string[]; click: (h: unknown, label: string) => Promise<void> } {
  const state = { label: cameraLabel };
  const clicks: string[] = [];
  const handle = { getAttribute: async (name: string) => (name === 'aria-label' ? state.label : null) };
  const page = {
    waitForSelector: async (selector: string) => {
      const wanted = selector.split(',').map((part) => part.trim());
      const present =
        state.label !== null &&
        wanted.some((part) => {
          const match = part.match(/aria-label\*="([^"]+)"/);
          return !!match && state.label!.includes(match[1]);
        });
      if (!present) throw new Error(`Timeout waiting for ${selector}`);
      return handle;
    },
  };
  const click = async (_handle: unknown, label: string) => {
    clicks.push(label);
    if (stuck || state.label === null) return;
    state.label = state.label.includes('Turn on') ? state.label.replace('Turn on', 'Turn off') : state.label.replace('Turn off', 'Turn on');
  };
  return { page, clicks, click };
}

async function meetCases(): Promise<void> {
  console.log('Meet lobby camera');
  let l = lobby('Turn off camera');
  let outcome = await settleMeetLobbyCamera(l.page, l.click, 50, {});
  check('switch off, camera on: it is turned off', outcome === 'turned-off' && l.clicks.join() === 'camera', `got ${outcome}, clicks ${l.clicks}`);

  l = lobby('Turn on camera');
  outcome = await settleMeetLobbyCamera(l.page, l.click, 50, {});
  check('switch off, camera already off: nothing is clicked', outcome === 'already-off' && l.clicks.length === 0, `got ${outcome}, clicks ${l.clicks}`);

  l = lobby(null);
  outcome = await settleMeetLobbyCamera(l.page, l.click, 50, {});
  check('switch off, no camera control: nothing is clicked', outcome === 'already-off' && l.clicks.length === 0, `got ${outcome}, clicks ${l.clicks}`);

  l = lobby('Turn off camera');
  outcome = await settleMeetLobbyCamera(l.page, l.click, 50, ON);
  check('switch on, camera on: it is left on', outcome === 'left-on' && l.clicks.length === 0, `got ${outcome}, clicks ${l.clicks}`);

  l = lobby('Turn on camera');
  outcome = await settleMeetLobbyCamera(l.page, l.click, 50, ON);
  check('switch on, camera off: it is turned on', outcome === 'turned-on' && l.clicks.join() === 'camera', `got ${outcome}, clicks ${l.clicks}`);

  l = lobby('Turn on camera', true);
  outcome = await settleMeetLobbyCamera(l.page, l.click, 50, ON);
  check('switch on, the click does not take: reported as still off', outcome === 'stayed-off' && l.clicks.join() === 'camera', `got ${outcome}, clicks ${l.clicks}`);

  l = lobby(null);
  outcome = await settleMeetLobbyCamera(l.page, l.click, 50, ON);
  check('switch on, no camera control: reported, nothing clicked', outcome === 'no-camera' && l.clicks.length === 0, `got ${outcome}, clicks ${l.clicks}`);

  check(
    'the step reads the selectors the lobby ships',
    googleCameraButtonSelectors.some((s) => s.includes('Turn off camera')) && googleCameraButtonSelectors.some((s) => s.includes('Turn on camera')),
  );
}

/**
 * A Teams pre-join screen as the live page builds it. The camera control is a switch
 * (`data-tid="toggle-video"`) with no aria-label, whose checked state is the camera's; null means
 * the screen has no switch. Beside it sits the "Background filters" button, whose aria-label reads
 * "Turn on video to use background effects" while the camera is off - wording a search for the
 * camera by label lands on. `legacyLabel` is the labelled camera button the switch-off path still
 * looks for. A click on the switch flips it, unless it is stuck.
 */
function prejoin(
  cameraOn: boolean | null,
  { stuck = false, legacyLabel = null as string | null } = {},
): { page: any; switchClicks: number; filtersClicks: number; legacyClicks: number } {
  const state = { cameraOn, legacyLabel, switchClicks: 0, filtersClicks: 0, legacyClicks: 0 };
  const labelled = (selector: string, label: string | null): boolean =>
    label !== null &&
    selector.split(',').some((part) => {
      const match = part.match(/aria-label\*="([^"]+)"/);
      return !!match && label.includes(match[1]);
    });
  const filtersLabel = (): string => (state.cameraOn === false ? 'Turn on video to use background effects' : 'Background filters');
  const target = (selector: string): 'switch' | 'legacy' | 'filters' | null => {
    if (selector.includes('data-tid="toggle-video"')) {
      if (state.cameraOn === null) return null;
      return selector.includes(':checked') && !state.cameraOn ? null : 'switch';
    }
    if (labelled(selector, state.legacyLabel)) return 'legacy';
    if (labelled(selector, filtersLabel())) return 'filters';
    return null;
  };
  const locator = (selector: string) => {
    const self = {
      first: () => self,
      waitFor: async () => {
        if (target(selector) === null) throw new Error(`Timeout waiting for ${selector}`);
      },
      isVisible: async () => target(selector) !== null,
      isChecked: async () => target(selector) === 'switch' && state.cameraOn === true,
      getAttribute: async (name: string) => {
        if (name !== 'aria-label') return null;
        const found = target(selector);
        return found === 'legacy' ? state.legacyLabel : found === 'filters' ? filtersLabel() : null;
      },
      click: async () => {
        const found = target(selector);
        if (found === 'switch') {
          state.switchClicks++;
          if (!stuck) state.cameraOn = !state.cameraOn;
        } else if (found === 'filters') {
          state.filtersClicks++;
        } else if (found === 'legacy') {
          state.legacyClicks++;
        }
      },
    };
    return self;
  };
  return {
    page: { locator, waitForTimeout: async () => undefined },
    get switchClicks() {
      return state.switchClicks;
    },
    get filtersClicks() {
      return state.filtersClicks;
    },
    get legacyClicks() {
      return state.legacyClicks;
    },
  };
}

async function teamsCases(): Promise<void> {
  console.log('Teams pre-join camera');
  const clicks = (p: { switchClicks: number; filtersClicks: number; legacyClicks: number }): string =>
    `${p.switchClicks} switch, ${p.filtersClicks} filters, ${p.legacyClicks} legacy clicks`;

  let p = prejoin(null, { legacyLabel: 'Turn off camera' });
  let outcome = await settleTeamsPrejoinCamera(p.page, 50, {});
  check('switch off, camera on: it is turned off', outcome === 'turned-off' && p.legacyClicks === 1, `got ${outcome}, ${clicks(p)}`);

  p = prejoin(null, { legacyLabel: 'Turn on camera' });
  outcome = await settleTeamsPrejoinCamera(p.page, 50, {});
  check('switch off, camera already off: nothing is clicked', outcome === 'already-off' && p.legacyClicks === 0, `got ${outcome}, ${clicks(p)}`);

  p = prejoin(true);
  outcome = await settleTeamsPrejoinCamera(p.page, 50, ON);
  check('logo on, camera on: it is left on', outcome === 'left-on' && p.switchClicks === 0, `got ${outcome}, ${clicks(p)}`);

  p = prejoin(false);
  outcome = await settleTeamsPrejoinCamera(p.page, 50, ON);
  check('logo on, camera off: the switch is turned on', outcome === 'turned-on' && p.switchClicks === 1, `got ${outcome}, ${clicks(p)}`);
  check('logo on, camera off: the background filters button is not mistaken for the camera', p.filtersClicks === 0, clicks(p));

  p = prejoin(false, { stuck: true });
  outcome = await settleTeamsPrejoinCamera(p.page, 50, ON);
  check('logo on, the click does not take: reported as still off', outcome === 'stayed-off' && p.switchClicks === 1, `got ${outcome}, ${clicks(p)}`);

  p = prejoin(null);
  outcome = await settleTeamsPrejoinCamera(p.page, 50, ON);
  check('logo on, no camera switch: reported, nothing clicked', outcome === 'no-camera' && p.switchClicks + p.filtersClicks === 0, `got ${outcome}, ${clicks(p)}`);
}

meetCases()
  .then(teamsCases)
  .then(() => {
    if (failed) {
      console.log(`\n${failed} check(s) failed`);
      process.exit(1);
    }
    console.log('\nall logo camera join checks passed');
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
