import type { Metadata } from "next";
import { BatchRulesEditor } from "@/components/settings/batch-rules-editor";
import { requireCapability } from "@/lib/auth";
import { can } from "@/lib/portal/roles";
import { getBatchRulesView } from "@/lib/settings/batch-rules";
import { formatDateTime } from "@/lib/time";

export const metadata: Metadata = { title: "Batchregler" };

// Open to everyone with the Indstillinger tab; only batchrules.edit gets the
// form and the "Gendan" buttons. The AI chat links here.
export default async function BatchRulesPage() {
  const ctx = await requireCapability("/indstillinger/batchregler", "settings.view");
  const view = await getBatchRulesView(ctx.claims);
  const self = ctx.claims.optiUserId;

  return (
    <BatchRulesEditor
      // A new version (a save, a restore, the chat) gives a fresh form.
      key={view.versionId ?? "default"}
      config={view.config}
      versionId={view.versionId}
      source={view.source}
      canEdit={can(ctx.role, "batchrules.edit")}
      history={view.history.map((v) => ({
        id: v.id,
        when: formatDateTime(v.createdAt.getTime()),
        who:
          v.createdBy === null
            ? "Systemet"
            : v.createdBy === self
              ? v.createdByName
                ? `${v.createdByName} (dig)`
                : "Dig"
              : (v.createdByName ?? "En anden bruger"),
        note: v.note,
        changes: !v.valid
          ? v.changes
          : v.first
          ? [v.createdBy === null ? "Standardreglerne." : "Første gemte version."]
          : v.changes.length > 0
            ? v.changes
            : ["Ingen ændringer."],
        valid: v.valid,
      }))}
    />
  );
}
