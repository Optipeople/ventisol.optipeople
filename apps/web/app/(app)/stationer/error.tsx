"use client";

import { StationsError } from "@/components/stations/stations-error";

export default function StationsPageError({ error }: { error: unknown }) {
  return <StationsError error={error} />;
}
