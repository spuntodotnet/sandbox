'use client';
import { rumAction } from '../lib/rum';

/** A chapter of « From zero »: an MP4 of public/videos/from-zero, rendered from video/ (Remotion).
    Nothing loads before a click but its poster. Plays and ends are RUM actions (lib/rum.ts). */
export function ChapterVideo({ id, title }: { id: string; title: string }) {
  const src = `/videos/from-zero/${id}`;
  return (
    <figure className="not-prose my-6">
      <video
        controls
        playsInline
        preload="none"
        poster={`${src}.jpg`}
        aria-label={title}
        className="aspect-video w-full rounded-xl border bg-black"
        onPlay={(e) => rumAction('video: play', { video: id, at: Math.round(e.currentTarget.currentTime) })}
        onEnded={() => rumAction('video: ended', { video: id })}
      >
        <source src={`${src}.mp4`} type="video/mp4" />
      </video>
    </figure>
  );
}
