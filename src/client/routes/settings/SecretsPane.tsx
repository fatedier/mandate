import { useEffect, useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ViewState";
import { Skeleton } from "@/components/ui/skeleton";
import { confirmAction } from "@/components/confirm-action";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { formatRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { errorText } from "@shared/error-text";
import { SECRET_NAME_ERROR, isSecretName, type SecretDto, type SecretsDto } from "@shared/secrets";
import { SettingsSection } from "./SettingsSection";
import { TextField } from "./settings-fields";

const EXISTS_ERROR = "A secret with this name exists. Replace it from its row.";

/** Secrets: the keys and tokens agents read from their files. Written and
 *  deleted here, never read back: a value is not shown anywhere. */
export function SecretsPane() {
  const [data, setData] = useState<SecretsDto | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [replacing, setReplacing] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch(api.secrets, { signal: controller.signal })
      .then((res) => readJson<SecretsDto>(res))
      .then((next) => { setData(next); setError(""); }, (err: unknown) => {
        if ((err as Error)?.name !== "AbortError") setError(errorText(err));
      });
    return () => controller.abort();
  }, [attempt]);

  if (error && !data) return <InlineError detail={error} onRetry={() => { setError(""); setAttempt((n) => n + 1); }}>Couldn't load secrets.</InlineError>;
  if (!data) return <SecretsSkeleton />;

  const remove = async (name: string) => {
    if (!(await confirmAction({
      title: `Delete ${name}?`,
      description: "Its file is removed. Commands that read it fail until it is added again.",
      confirmLabel: "Delete"
    }))) return;
    try {
      setData(await readJson<SecretsDto>(await fetch(api.secret(name), { method: "DELETE" })));
      if (replacing === name) setReplacing(null);
      toast.success(`Deleted ${name}.`);
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <p data-slot="secrets-intro" className="px-1 text-xs leading-relaxed text-muted-foreground">
        Saved as files in <code className="font-mono">{data.dir}/</code> for agent commands. Values aren&apos;t shown here, but anything an agent prints appears in chat.
      </p>
      <SettingsSection
        title="Secrets"
        titleMeta={data.secrets.length > 0 ? <span className="num text-2xs text-faint">{data.secrets.length} stored</span> : undefined}
        rows
        headerSlot={<Button variant="outline" size="xs" disabled={adding} onClick={() => { setAdding(true); setReplacing(null); }}>Add secret</Button>}
      >
        {adding && (
          <AddSecretForm
            taken={(name) => data.secrets.some((s) => s.name === name)}
            onCancel={() => setAdding(false)}
            onSaved={(next, name) => { setData(next); setAdding(false); toast.success(`Saved ${name}.`); }}
          />
        )}
        {data.secrets.length > 0 && (
          <div
            data-slot="secrets-head"
            aria-hidden
            className="hidden grid-cols-[minmax(0,1.2fr)_minmax(0,1.6fr)_4.5rem_4.25rem] items-center gap-3 bg-background/45 px-3.5 py-1.5 text-2xs font-medium text-faint sm:grid"
          >
            <span>Name</span>
            <span>For</span>
            <span className="text-right">Updated</span>
            <span />
          </div>
        )}
        {data.secrets.length === 0 && !adding ? (
          <div data-slot="secrets-empty" className="px-4 py-6 text-center text-sm text-muted-foreground">
            No secrets yet.
          </div>
        ) : data.secrets.map((secret) => (
          <SecretRow
            key={secret.name}
            secret={secret}
            replacing={replacing === secret.name}
            onReplace={() => { setReplacing(secret.name); setAdding(false); }}
            onCancel={() => setReplacing(null)}
            onSaved={(next) => { setData(next); setReplacing(null); toast.success(`Saved ${secret.name}.`); }}
            onDelete={() => void remove(secret.name)}
          />
        ))}
      </SettingsSection>
    </div>
  );
}

function SecretRow({ secret, replacing, onReplace, onCancel, onSaved, onDelete }: {
  secret: SecretDto;
  replacing: boolean;
  onReplace: () => void;
  onCancel: () => void;
  onSaved: (next: SecretsDto) => void;
  onDelete: () => void;
}) {
  return (
    <div data-slot="secret-row" data-name={secret.name} className="group/row px-3.5 py-2 transition-colors hover:bg-sel">
      <div className="grid min-w-0 grid-cols-[minmax(0,1.2fr)_minmax(0,1.6fr)_4.5rem_4.25rem] items-center gap-3 max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-2 max-sm:gap-y-0.5">
        <span data-slot="secret-name" className="min-w-0 truncate font-mono text-xs font-semibold" title={secret.name}>{secret.name}</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground max-sm:order-3 max-sm:col-span-2 max-sm:whitespace-normal" title={secret.for}>{secret.for}</span>
        <span className="num shrink-0 text-right text-2xs whitespace-nowrap text-chrome max-sm:order-4 max-sm:col-span-2 max-sm:text-left">{formatRelativeTime(secret.updatedAt)}</span>
        <span className="flex shrink-0 items-center justify-end gap-0.5 pointer-coarse:gap-4 max-sm:order-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Replace"
            title="Replace"
            disabled={replacing}
            onClick={onReplace}
            className="text-faint group-hover/row:text-muted-foreground hover:text-foreground"
          >
            <Pencil aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Delete"
            title="Delete"
            onClick={onDelete}
            className="text-faint group-hover/row:text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </span>
      </div>
      {replacing && <ReplaceSecretForm secret={secret} onCancel={onCancel} onSaved={onSaved} />}
    </div>
  );
}

function AddSecretForm({ taken, onCancel, onSaved }: {
  taken: (name: string) => boolean;
  onCancel: () => void;
  onSaved: (next: SecretsDto, name: string) => void;
}) {
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const trimmed = name.trim();
  const nameError = trimmed === "" ? null : !isSecretName(trimmed) ? SECRET_NAME_ERROR : taken(trimmed) ? EXISTS_ERROR : null;
  const ready = trimmed !== "" && nameError === null && value.trim() !== "" && !saving;
  const save = async () => {
    if (!ready) return;
    setSaving(true);
    setFailed(null);
    try {
      const next = await readJson<SecretsDto>(await fetch(api.secret(trimmed), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value, for: purpose.trim(), create: true })
      }));
      onSaved(next, trimmed);
    } catch (err) {
      setFailed(errorText(err));
      setSaving(false);
    }
  };
  return (
    <div data-slot="secret-add" className="flex flex-col gap-3 px-3.5 py-3">
      <TextField
        label="Name"
        mono
        value={name}
        onChange={setName}
        hint={nameError ? <span data-slot="secret-name-error" className="text-destructive">{nameError}</span> : "Letters, digits, -, _, and . (used as filename)."}
      />
      <TextField label="For" value={purpose} placeholder={'What it is, such as "Staging API admin key"'} onChange={setPurpose} />
      <MaskedValue label="Value" value={value} onChange={setValue} />
      <FormActions failed={failed} saving={saving} ready={ready} onCancel={onCancel} onSave={() => void save()} />
    </div>
  );
}

function ReplaceSecretForm({ secret, onCancel, onSaved }: { secret: SecretDto; onCancel: () => void; onSaved: (next: SecretsDto) => void }) {
  const [purpose, setPurpose] = useState(secret.for);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const changed = value.trim() !== "" || purpose.trim() !== secret.for;
  const ready = changed && !saving;
  const save = async () => {
    if (!ready) return;
    setSaving(true);
    setFailed(null);
    try {
      const next = await readJson<SecretsDto>(await fetch(api.secret(secret.name), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(value.trim() !== "" ? { value } : {}), for: purpose.trim() })
      }));
      onSaved(next);
    } catch (err) {
      setFailed(errorText(err));
      setSaving(false);
    }
  };
  return (
    <div data-slot="secret-replace" className="mt-2 flex flex-col gap-3 rounded-lg border border-border bg-background p-3">
      <TextField label="For" value={purpose} onChange={setPurpose} />
      <MaskedValue label="New value" value={value} onChange={setValue} autoFocus />
      <FormActions failed={failed} saving={saving} ready={ready} onCancel={onCancel} onSave={() => void save()} />
    </div>
  );
}

/** A value typed or pasted, masked as a password is, yet room for a key of many lines. */
function MaskedValue({ label, value, onChange, autoFocus }: { label: string; value: string; onChange: (value: string) => void; autoFocus?: boolean }) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-sm">
      <span className="label-micro text-chrome">{label}</span>
      <textarea
        rows={1}
        value={value}
        data-slot="secret-value"
        autoFocus={autoFocus}
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        className="max-h-32 min-h-9 resize-y rounded-md border border-border bg-background px-3 py-[7px] font-mono text-xs leading-5 outline-none [-webkit-text-security:disc] focus:border-ring focus:ring-[3px] focus:ring-ring/20"
      />
    </label>
  );
}

function FormActions({ failed, saving, ready, onCancel, onSave }: { failed: string | null; saving: boolean; ready: boolean; onCancel: () => void; onSave: () => void }) {
  return (
    <div className="flex items-center gap-2">
      {failed && <span role="alert" className="min-w-0 text-xs text-destructive">{failed}</span>}
      <span className="flex-1" />
      <Button variant="ghost" size="xs" disabled={saving} onClick={onCancel}>Cancel</Button>
      <Button size="xs" disabled={!ready} onClick={onSave} className={cn(saving && "opacity-60")}>{saving ? "Saving…" : "Save"}</Button>
    </div>
  );
}

function SecretsSkeleton() {
  return (
    <div className="flex flex-col gap-3">
      <Skeleton className="h-3 w-full max-w-lg" />
      <div className="overflow-hidden rounded-lg border border-border-soft bg-panel">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 border-t border-border-soft px-4 py-3 first:border-t-0">
            <Skeleton className="h-3 w-40" />
            <Skeleton className="h-3 w-56" />
          </div>
        ))}
      </div>
    </div>
  );
}
