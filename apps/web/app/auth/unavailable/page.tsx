import type { Metadata } from "next";
import {
  AuthCardHeader,
  AuthScreen,
  authBodyTextClasses,
  authCardClasses,
} from "@optipeople/ui/blocks";
import { buttonClasses } from "@optipeople/ui";
import { AutoReturn } from "@/components/live/live-refresh";
import { safeNextPath } from "@/lib/site";

export const metadata: Metadata = { title: "Ingen forbindelse" };

const AUTH_FOOTER_LINKS = [
  {
    label: "Handelsbetingelser",
    href: "https://optipeople.com/terms-and-conditions/",
  },
];

/**
 * Where /auth/refresh sends the user when OptiCloud cannot be reached. The
 * session cookies are untouched, so trying again picks up where they were.
 */
export default async function AuthUnavailablePage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  const back = safeNextPath(next);

  return (
    <AuthScreen footerLinks={AUTH_FOOTER_LINKS}>
      <div className={authCardClasses}>
        <AuthCardHeader eyebrow="Ventisol rapporter" title="Ingen forbindelse til OptiCloud" />
        <p className={authBodyTextClasses}>
          OptiCloud svarer ikke lige nu. Du er stadig logget ind. Siden prøver
          igen af sig selv hvert minut.
        </p>
        {/* A wall screen sent here must find its way back without a hand on it. */}
        <AutoReturn href={back} />
        <div className="pt-3">
          {/* A plain link, not next/link: it must load the page fresh, not from the client cache. */}
          <a
            href={back}
            className={buttonClasses({ variant: "secondary" })}
          >
            Prøv igen
          </a>
        </div>
      </div>
    </AuthScreen>
  );
}
