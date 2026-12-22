/**
 * Video recording wiring — the server-side x11grab capture, delivered as recording.v1 chunks.
 *
 * VideoRecordingService captures the bot's Xvfb display plus the meeting audio in one ffmpeg and
 * hands each finished fragment here; this file uploads it through the SAME chunk endpoint the audio
 * recording already uses (`inv.recordingUploadUrl`), tagged `media_type: "video"` so meeting-api
 * keys it to its own MediaFile. The master is assembled server-side on read, so nothing here has to
 * concatenate or hold the recording in memory.
 *
 * Uploads are SERIALIZED on a promise queue: chunk_seq order is what makes the server's byte-concat
 * reproduce a playable fragmented mp4, so fragment N must land before N+1. A failed upload is logged
 * and skipped rather than retried forever — losing one 15-second fragment degrades the recording,
 * whereas blocking the queue would lose everything after it.
 *
 * Gating: `recordingEnabled`, RECORD_VIDEO=true on the deployment, and a Google Meet meeting. The env
 * is the switch because the capture cost is a deployment property (a bot pool sized for audio cannot
 * absorb an encode). `captureModes` is not: meeting-api sends ["audio", "video"] with every recorded
 * meeting, so reading it recorded the screen everywhere, RECORD_VIDEO off included. Meet only, because
 * Teams video is H.264, which this browser cannot decode (see the capture bridge's video diagnostics):
 * a Teams capture would hold the tiles and never a shared screen.
 *
 * L4-gated (needs ffmpeg + PulseAudio + a live X display) — proven on a real bot, not unit tests.
 * Every path is best-effort: a recording fault must never change the bot's join/leave/exit.
 */
import * as fs from 'fs';
import { RecordingService, VideoRecordingService, VIDEO_MEDIA_FORMAT } from '@vexa/recording';
import type { Invocation } from './config.js';

/** True when this invocation should capture the display as well as the audio. */
export function wantsVideoCapture(inv: Invocation, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(inv.recordingEnabled) && env.RECORD_VIDEO === 'true' && inv.platform === 'google_meet';
}

/**
 * Start video capture and stream its fragments to the recordings chunk endpoint. Returns an
 * idempotent best-effort stop that flushes the tail fragment and sends the empty `is_final` chunk
 * that flips the recording to COMPLETED.
 *
 * Call from pipeline.start() (post-admission, so capture begins once the meeting is actually
 * rendering) and the returned stop from pipeline.stop().
 */
export interface VideoCapture {
  start(): void;
  stop(): Promise<unknown>;
  cleanup(): Promise<unknown>;
  getStartTime(): number;
}

export interface VideoUploader {
  uploadChunk(
    url: string, token: string, bytes: Buffer, seq: number, isFinal: boolean, format?: string, mediaType?: string, elapsedSeconds?: number,
  ): Promise<unknown>;
}

export interface VideoRecordingOptions {
  /** Whether the meeting was discarded (`attend discard`). From then on no fragment and no final
   *  marker is uploaded: the fragments already sent are erased by meeting-api with the meeting. */
  discarded?: () => boolean;
  createCapture?: (opts: { meetingId: number; sessionUid: string; onSegment: (seq: number, absPath: string) => void }) => VideoCapture;
  createUploader?: (meetingId: number, sessionUid: string) => VideoUploader;
}

export function startVideoRecording(inv: Invocation, log: (m: string) => void, options: VideoRecordingOptions = {}): () => Promise<void> {
  const {
    discarded = () => false,
    createCapture = (opts) => new VideoRecordingService(opts),
    createUploader = (id, uid) => new RecordingService(id, uid),
  } = options;
  const meetingId = inv.meeting_id ?? 0;
  const sessionUid = inv.connectionId ?? inv.nativeMeetingId ?? 'session';
  const uploadUrl = inv.recordingUploadUrl;
  const token = inv.internalSecret ?? '';

  // A video recording shares the audio recording's session_uid on purpose: meeting-api keys the
  // MediaFile on (session_uid, media_type), so the two land as siblings of one Recording row.
  const uploader = uploadUrl ? createUploader(meetingId, sessionUid) : null;
  let queue: Promise<void> = Promise.resolve();
  let uploaded = 0;
  let lastSeq = -1;

  let svc: VideoCapture | null = null;
  // Seconds of capture so far, from the CAPTURE's own clock. RecordingService derives this from
  // its own start(), which this path never calls - it borrows the service purely as an uploader -
  // so without passing it every video media file lands with a null duration, and nothing
  // downstream can tell a whole meeting from the first ten seconds of one.
  const elapsedSeconds = (): number | undefined => {
    const t = svc?.getStartTime() ?? 0;
    return t > 0 ? (Date.now() - t) / 1000 : undefined;
  };

  try {
    svc = createCapture({
      meetingId,
      sessionUid,
      onSegment: (seq, absPath) => {
        lastSeq = Math.max(lastSeq, seq);
        if (!uploader || !uploadUrl) return;
        queue = queue.then(async () => {
          // Checked when the fragment's turn comes, not when it was queued: a discard also drops
          // the fragments still waiting behind a slow upload.
          if (discarded()) return;
          try {
            const bytes = await fs.promises.readFile(absPath);
            await uploader.uploadChunk(uploadUrl, token, bytes, seq, false, VIDEO_MEDIA_FORMAT, 'video', elapsedSeconds());
            uploaded += 1;
          } catch (e) {
            // Skip, do not retry: the next fragment is already being written, and a stalled queue
            // would cost the rest of the meeting rather than these few seconds.
            log(`video-rec: fragment ${seq} upload failed, skipping: ${String(e)}`);
          }
        });
      },
    });
    svc.start();
    log(`video-rec: started (session ${sessionUid})`);
  } catch (e) {
    log(`video-rec: start FAILED (session ${sessionUid}): ${String(e)}`);
    svc = null;
  }

  let stopped = false;
  return async () => {
    if (stopped || !svc) return;
    stopped = true;
    const s = svc;
    try {
      await s.stop();   // flushes the tail fragment through onSegment
      await queue;      // drain the uploads those emitted
      if (discarded()) {
        log(`video-rec: discarded (session ${sessionUid}) - nothing more uploaded`);
      } else if (uploader && uploadUrl && uploaded > 0) {
        // The empty is_final chunk is the COMPLETED signal — the same convention the audio sink
        // uses. Sent only when something actually uploaded, so a capture that never produced a
        // fragment does not register an empty video media-file.
        try {
          // Sent after stop(), so this elapsed is the recording's FINAL length - and the last
          // chunk's value is the one the media file keeps.
          await uploader.uploadChunk(uploadUrl, token, Buffer.alloc(0), lastSeq + 1, true, VIDEO_MEDIA_FORMAT, 'video', elapsedSeconds());
          log(`video-rec: finalized ${uploaded} fragment(s) (session ${sessionUid})`);
        } catch (e) {
          log(`video-rec: finalize failed (session ${sessionUid}): ${String(e)}`);
        }
      } else if (uploaded === 0) {
        log(`video-rec: no fragments produced (session ${sessionUid}) — nothing to finalize`);
      }
    } catch (e) {
      log(`video-rec: stop FAILED (session ${sessionUid}): ${String(e)}`);
    } finally {
      await s.cleanup().catch(() => { /* best-effort */ });
    }
  };
}
