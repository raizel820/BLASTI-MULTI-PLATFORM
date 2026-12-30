'use client';

/**
 * AggressiveTurnAlert — 0.6.126 PHONE-CALL LAYOUT redesign.
 *
 * Audit requirement: "the notification layout should be similar to phone call
 * layout with both full screen layout and minimal notification with stop
 * button". The full-screen half is THIS component: when the call fires (or
 * the full-screen intent launches the app over the keyguard), the customer
 * sees a real incoming-call screen:
 *
 *   ┌──────────────────────────────┐
 *   │  BLASTI • It's your turn     │
 *   │  Agency name                 │
 *   │  Go to counter X             │
 *   │                              │
 *   │        ╭──────────╮          │
 *   │        │  (ring)  │   ← pulsing call avatar
 *   │        │ Ticket # │   ← massive ticket number
 *   │        ╰──────────╯          │
 *   │                              │
 *   │    ⬤ green        ⬤ red     │
 *   │   "I'm Here"     "Stop"      │  ← answer / decline call buttons
 *   └──────────────────────────────┘
 *
 * Behavior kept from the previous version: sound loop + vibration loop +
 * mute toggle; both buttons acknowledge (sleep-mode) and dismiss. The
 * MINIMAL half of the requirement lives in the native notification
 * (BlastiFirebaseMessagingService: CallStyle shade entry + Stop action).
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useLanguage } from '@/hooks/use-language';
import { BellRing, ChevronsRight, UserCheck, Volume2, VolumeX } from 'lucide-react';
import { startNotificationSound, stopNotificationSound } from '@/lib/sounds';
import { closeTurnNotifications } from '@/lib/turn-alert-sleep';

interface AggressiveTurnAlertProps {
  visible: boolean;
  ticketNumber: string;
  agencyName: string;
  /** r21-8 — counter pointer from the queue:called payload (optional). */
  counterName?: string;
  onDismiss: () => void;
}

export function AggressiveTurnAlert({ visible, ticketNumber, agencyName, counterName, onDismiss }: AggressiveTurnAlertProps) {
  const { t } = useLanguage();
  const [soundMuted, setSoundMuted] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Vibrate phone — call-like repeating pattern until dismissed
  useEffect(() => {
    if (!visible) return;
    if ('vibrate' in navigator) {
      const pattern = [500, 250, 500, 250, 500, 250, 800];
      navigator.vibrate(pattern);
      const interval = setInterval(() => {
        navigator.vibrate(pattern);
      }, 3000);
      return () => {
        clearInterval(interval);
        navigator.vibrate(0); // Stop vibration
      };
    }
  }, [visible]);

  // 0.8.10 — single clean effect avoids double startNotificationSound() on
  // mount and keeps mute/unmute strictly synchronized with both audio sources.
  useEffect(() => {
    if (!visible) {
      stopNotificationSound();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.currentTime = 0;
        audioRef.current = null;
      }
      return;
    }

    if (soundMuted) {
      stopNotificationSound();
      if (audioRef.current) {
        audioRef.current.pause();
      }
      return;
    }

    startNotificationSound();
    if (!audioRef.current) {
      const audio = new Audio('/blasti_alarm.wav');
      audio.loop = true;
      audio.volume = 1.0;
      audioRef.current = audio;
    }
    audioRef.current.play().catch(() => {
      // Browser autoplay policy fallback — sounds.ts chime still plays
    });

    return () => {
      stopNotificationSound();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.currentTime = 0;
        audioRef.current = null;
      }
    };
  }, [visible, soundMuted]);

  const handleDismiss = useCallback(() => {
    stopNotificationSound();
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if ('vibrate' in navigator) {
      navigator.vibrate(0);
    }
    closeTurnNotifications();
    onDismiss();
  }, [onDismiss]);

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.3 }}
          className="fixed inset-0 z-[9999] flex flex-col items-center overflow-hidden"
          role="alertdialog"
          aria-label={t('itIsYourTurn')}
          style={{
            background: 'linear-gradient(180deg, #0f172a 0%, #134e4a 55%, #0f172a 100%)',
          }}
        >
          {/* Soft call-screen glow behind the avatar */}
          <div
            className="absolute inset-x-0 top-1/4 h-1/2 -translate-y-1/2 pointer-events-none"
            style={{ background: 'radial-gradient(ellipse at center, rgba(16,185,129,0.28) 0%, transparent 65%)' }}
          />

          {/* Mute toggle (safe-area aware for notched Android/iOS screens) */}
          <button
            onClick={() => setSoundMuted(!soundMuted)}
            className="absolute top-[max(1.5rem,env(safe-area-inset-top))] end-6 h-12 w-12 rounded-full bg-white/10 flex items-center justify-center z-10"
            aria-label={soundMuted ? 'Unmute sound' : 'Mute sound'}
          >
            {soundMuted ? <VolumeX className="h-6 w-6 text-white/80" /> : <Volume2 className="h-6 w-6 text-white/80" />}
          </button>

          {/* ── Header: caller identity ── */}
          <div className="flex flex-col items-center pt-[max(3.5rem,env(safe-area-inset-top))] px-6 text-center z-10">
            <span className="text-[0.65rem] font-bold tracking-[0.3em] text-emerald-400/80 uppercase mb-3">
              BLASTI
            </span>
            <motion.h1
              animate={{ scale: [1, 1.04, 1] }}
              transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
              className="text-3xl sm:text-4xl font-black text-white"
            >
              {t('itIsYourTurn')}
            </motion.h1>
            <p className="text-base text-white/60 mt-2">{t('turnAlertSubtitle')}</p>

            {/* Caller: the agency */}
            <p className="text-xl font-bold text-white mt-6">{agencyName || 'BLASTI'}</p>
            {counterName ? (
              <motion.span
                animate={{ opacity: [0.85, 1, 0.85] }}
                transition={{ duration: 1.4, repeat: Infinity }}
                className="mt-3 inline-block rounded-full bg-emerald-500/20 border border-emerald-400/40 px-4 py-1.5 text-sm font-bold text-emerald-200"
              >
                {t('goCounterName', { name: counterName })}
              </motion.span>
            ) : null}
          </div>

          {/* ── Center: pulsing call avatar with the ticket number ── */}
          <div className="relative flex flex-col items-center justify-center grow z-10 px-6">
            {/* Expanding rings — incoming-call ripple */}
            <motion.div
              animate={{ scale: [1, 1.9], opacity: [0.5, 0] }}
              transition={{ duration: 2, repeat: Infinity, ease: 'easeOut' }}
              className="absolute h-44 w-44 rounded-full border-2 border-emerald-400/60"
            />
            <motion.div
              animate={{ scale: [1, 1.9], opacity: [0.5, 0] }}
              transition={{ duration: 2, repeat: Infinity, ease: 'easeOut', delay: 1 }}
              className="absolute h-44 w-44 rounded-full border-2 border-emerald-400/60"
            />
            <motion.div
              animate={{ scale: [1, 1.08, 1] }}
              transition={{ duration: 1.2, repeat: Infinity, ease: 'easeInOut' }}
              className="relative flex h-44 w-44 items-center justify-center rounded-full"
              style={{ background: 'radial-gradient(circle, rgba(16,185,129,0.35) 0%, rgba(16,185,129,0.12) 70%)', border: '2px solid rgba(16,185,129,0.5)' }}
            >
              <BellRing className="h-14 w-14 text-emerald-200" />
            </motion.div>

            {/* Ticket number — MASSIVE, the information that matters */}
            <motion.div
              animate={{ scale: [1, 1.05, 1] }}
              transition={{ duration: 0.8, repeat: Infinity, ease: 'easeInOut' }}
              className="mt-8 rounded-3xl bg-white/10 backdrop-blur-sm border border-white/15 px-10 py-5"
            >
              <span className="font-ticket text-6xl sm:text-7xl font-black text-white tracking-wider tabular-nums">
                {ticketNumber}
              </span>
            </motion.div>
          </div>

          {/* ── Bottom: SLIDE-TO-STOP + 2 functionally distinct actions ── */}
          <div className="w-full px-8 pb-[max(2rem,env(safe-area-inset-bottom))] z-10">
            <SlideToStop
              label={t('turnAlertStop')}
              onComplete={handleDismiss}
            />
            <div className="mx-auto mt-6 flex max-w-md items-end justify-center gap-16 sm:gap-24">
              {/* Mute / Unmute sound without dismissing */}
              <div className="flex flex-col items-center gap-3">
                <motion.button
                  whileTap={{ scale: 0.9 }}
                  onClick={() => setSoundMuted((m) => !m)}
                  className={`flex h-16 w-16 items-center justify-center rounded-full shadow-2xl border ${
                    soundMuted
                      ? 'bg-amber-500/90 border-amber-300/60'
                      : 'bg-white/15 border-white/25 backdrop-blur-sm'
                  }`}
                  aria-label={soundMuted ? 'Unmute sound' : 'Mute sound'}
                  aria-pressed={soundMuted}
                >
                  {soundMuted ? (
                    <VolumeX className="h-7 w-7 text-white" />
                  ) : (
                    <Volume2 className="h-7 w-7 text-white" />
                  )}
                </motion.button>
                <span className="text-sm font-bold text-white/80">
                  {soundMuted ? (t('unmute') || 'Unmute') : (t('mute') || 'Mute')}
                </span>
              </div>

              {/* Acknowledge — I'm Here */}
              <div className="flex flex-col items-center gap-3">
                <motion.button
                  whileTap={{ scale: 0.9 }}
                  onClick={handleDismiss}
                  className="flex h-20 w-20 items-center justify-center rounded-full shadow-2xl bg-emerald-500"
                  aria-label={t('imHere')}
                >
                  <UserCheck className="h-9 w-9 text-white" />
                </motion.button>
                <span className="text-sm font-bold text-white/80">{t('imHere')}</span>
              </div>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * 0.6.145 — SlideToStop: draggable thumb on a rounded track. Completing
 * the drag (≥85% of the track, either direction — RTL users slide left)
 * fires onComplete and the alert stops; releasing early snaps the thumb
 * back. Direction-agnostic so the same control works in ltr and rtl.
 */
function SlideToStop({ label, onComplete }: { label: string; onComplete: () => void }) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const THUMB = 56;
  const [done, setDone] = useState(false);

  const handleDragEnd = useCallback(
    (_e: unknown, info: { offset: { x: number } }) => {
      const width = trackRef.current?.offsetWidth ?? 320;
      const max = Math.max(1, width - THUMB - 8);
      if (Math.abs(info.offset.x) >= max * 0.85) {
        setDone(true);
        onComplete();
      }
    },
    [onComplete],
  );

  return (
    <div
      ref={trackRef}
      className="relative mx-auto h-14 w-full max-w-md overflow-hidden rounded-full border border-white/20 bg-white/10 backdrop-blur-sm"
      role="slider"
      aria-label={label}
      aria-valuenow={done ? 1 : 0}
      aria-valuemin={0}
      aria-valuemax={1}
    >
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm font-bold text-white/70">
        {label}
      </span>
      <motion.button
        type="button"
        drag="x"
        dragConstraints={trackRef}
        dragElastic={0.05}
        dragMomentum={false}
        onDragEnd={handleDragEnd}
        whileTap={{ scale: 1.05 }}
        className="absolute start-1 top-1 flex h-12 w-12 items-center justify-center rounded-full shadow-xl"
        style={{ background: '#dc2626', touchAction: 'none' }}
        aria-label={label}
      >
        <ChevronsRight className="h-6 w-6 text-white rtl:rotate-180" />
      </motion.button>
    </div>
  );
}
