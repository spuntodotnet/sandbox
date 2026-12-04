'use client';
import { useEffect } from 'react';
import { startRum } from '../lib/rum';

/** Starts the RUM (lib/rum.ts) once, on every page. */
export function Rum() {
  useEffect(startRum, []);
  return null;
}
