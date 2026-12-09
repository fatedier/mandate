import { DISABLE_TEXT_ASSIST_PROPS } from "@/lib/input-assist";
import { cn } from "@/lib/utils";

export function TextInput({
  label,
  value,
  onChange,
  placeholder,
  description,
  type = "text",
  mono = false,
  autoFocus = false
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  description?: string;
  type?: string;
  mono?: boolean;
  autoFocus?: boolean;
}) {
  return (
    <label className="flex flex-col gap-1.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <input
        className={cn(
          "h-10 rounded-md border border-border bg-background px-3 text-sm outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20",
          mono && "font-mono text-sm"
        )}
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoFocus={autoFocus}
        {...DISABLE_TEXT_ASSIST_PROPS}
      />
      {description && <span className="text-xs leading-5 text-muted-foreground">{description}</span>}
    </label>
  );
}
