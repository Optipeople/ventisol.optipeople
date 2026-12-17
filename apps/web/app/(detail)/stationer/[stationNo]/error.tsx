"use client";

import { StationsError } from "@/components/stations/stations-error";

export default function StationPageError({ error }: { error: unknown }) {
  return <StationsError error={error} />;
}
