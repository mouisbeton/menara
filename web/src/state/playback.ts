// Playback lives entirely in the browser. Recording is the backend's job, but
// reviewing a flight is not: a recording can be opened on any laptop with the
// built bundle, offline, and two people can scrub the same flight
// independently — and the replay path can never fire while the aircraft is up.
import { create } from "zustand";
import { api } from "../api/client";
import { parseRecording, type Recording } from "../playback/format";
import { Player } from "../playback/player";
import { useStore } from "./store";

export const SPEEDS = [0.5, 1, 2, 4, 8, 16];

interface PlaybackState {
  recording: Recording | null;
  player: Player | null;
  playing: boolean;
  time: number;
  speed: number;
  loading: boolean;
  error: string | null;

  open: (name: string, text: string) => void;
  openRemote: (name: string) => Promise<void>;
  openFile: (file: File) => Promise<void>;
  exit: () => void;
  play: () => void;
  pause: () => void;
  seek: (t: number) => void;
  /** Seek from a scrubber drag; coalesced to one re-fold per frame. */
  scrub: (t: number) => void;
  setSpeed: (speed: number) => void;
  clearError: () => void;
}

export const usePlayback = create<PlaybackState>((set, get) => ({
  recording: null,
  player: null,
  playing: false,
  time: 0,
  speed: 1,
  loading: false,
  error: null,

  open: (name, text) => {
    get().player?.stop();
    let recording: Recording;
    try {
      recording = parseRecording(name, text);
    } catch (err) {
      set({ error: (err as Error).message, loading: false, recording: null, player: null });
      return;
    }
    // The replay and the live view share one store, so entering playback wipes
    // whatever the aircraft last said rather than blending the two.
    const store = useStore.getState();
    store.resetLive();
    store.setWsConnected(false);

    const player = new Player(recording, {
      event: (e) => useStore.getState().ingest(e),
      reset: () => useStore.getState().resetLive(),
      time: (time, playing) => set({ time, playing }),
    });
    player.setSpeed(get().speed);
    set({ recording, player, playing: false, time: 0, loading: false, error: null });
  },

  openRemote: async (name) => {
    set({ loading: true, error: null });
    try {
      get().open(name, await api.recording.download(name));
    } catch (err) {
      set({ error: (err as Error).message, loading: false });
    }
  },

  openFile: async (file) => {
    set({ loading: true, error: null });
    try {
      get().open(file.name, await file.text());
    } catch (err) {
      set({ error: (err as Error).message, loading: false });
    }
  },

  // Leaving playback clears the replay off the shared store; App then
  // reconnects the websocket and the live view fills in again.
  exit: () => {
    get().player?.stop();
    useStore.getState().resetLive();
    set({ recording: null, player: null, playing: false, time: 0, error: null });
  },

  play: () => get().player?.play(),
  pause: () => get().player?.pause(),
  seek: (t) => get().player?.seek(t),
  scrub: (t) => get().player?.scrub(t),
  setSpeed: (speed) => {
    get().player?.setSpeed(speed);
    set({ speed });
  },
  clearError: () => set({ error: null }),
}));
