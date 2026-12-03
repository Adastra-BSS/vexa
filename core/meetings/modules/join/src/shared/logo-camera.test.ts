/**
 * The logo camera switch as the join flows read it, and the Google Meet lobby's camera step.
 *
 * The bot installs a camera that shows a still logo (BOT_LOGO_CAMERA, the bot service's
 * logo-camera.ts) for exactly the platforms listed here, and each of those join flows must then
 * leave the camera on instead of turning it off. The two have to agree: a camera installed where
 * the join turns it off shows nothing, and a join that leaves the camera on where none is
 * installed changes nothing either, but a platform in neither list must behave as it always did.
 *
 * The Meet page is a stand-in with only what the step touches: waitForSelector, and a handle that
 * reports its aria-label. No browser, no live meeting.
 *
 * Run: npx tsx src/shared/logo-camera.test.ts
 */
import { LOGO_CAMERA_PLATFORMS, keepsCameraOnForLogo, logoCameraEnabled } from './logo-camera';
import { settleMeetLobbyCamera } from '../googlemeet/join';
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

/** A Meet lobby whose camera control carries this aria-label, or none when the label is null. */
function lobby(cameraLabel: string | null): { page: any; clicks: string[] } {
  const clicks: string[] = [];
  const handle = { getAttribute: async (name: string) => (name === 'aria-label' ? cameraLabel : null) };
  const page = {
    waitForSelector: async (selector: string) => {
      const wanted = selector.split(',').map((part) => part.trim());
      const present =
        cameraLabel !== null &&
        wanted.some((part) => {
          const match = part.match(/aria-label\*="([^"]+)"/);
          return !!match && cameraLabel.includes(match[1]);
        });
      if (!present) throw new Error(`Timeout waiting for ${selector}`);
      return handle;
    },
  };
  return { page, clicks };
}

async function meetCases(): Promise<void> {
  console.log('Meet lobby camera');
  const click = (clicks: string[]) => async (_handle: unknown, label: string) => {
    clicks.push(label);
  };

  let l = lobby('Turn off camera');
  let outcome = await settleMeetLobbyCamera(l.page, click(l.clicks), 50, {});
  check('switch off, camera on: it is turned off', outcome === 'turned-off' && l.clicks.join() === 'camera', `got ${outcome}, clicks ${l.clicks}`);

  l = lobby('Turn on camera');
  outcome = await settleMeetLobbyCamera(l.page, click(l.clicks), 50, {});
  check('switch off, camera already off: nothing is clicked', outcome === 'already-off' && l.clicks.length === 0, `got ${outcome}, clicks ${l.clicks}`);

  l = lobby(null);
  outcome = await settleMeetLobbyCamera(l.page, click(l.clicks), 50, {});
  check('switch off, no camera control: nothing is clicked', outcome === 'already-off' && l.clicks.length === 0, `got ${outcome}, clicks ${l.clicks}`);

  l = lobby('Turn off camera');
  outcome = await settleMeetLobbyCamera(l.page, click(l.clicks), 50, ON);
  check('switch on, camera on: it is left on', outcome === 'left-on' && l.clicks.length === 0, `got ${outcome}, clicks ${l.clicks}`);

  l = lobby('Turn on camera');
  outcome = await settleMeetLobbyCamera(l.page, click(l.clicks), 50, ON);
  check('switch on, camera off: it is turned on', outcome === 'turned-on' && l.clicks.join() === 'camera', `got ${outcome}, clicks ${l.clicks}`);

  l = lobby(null);
  outcome = await settleMeetLobbyCamera(l.page, click(l.clicks), 50, ON);
  check('switch on, no camera control: reported, nothing clicked', outcome === 'no-camera' && l.clicks.length === 0, `got ${outcome}, clicks ${l.clicks}`);

  check(
    'the step reads the selectors the lobby ships',
    googleCameraButtonSelectors.some((s) => s.includes('Turn off camera')) && googleCameraButtonSelectors.some((s) => s.includes('Turn on camera')),
  );
}

meetCases()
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
