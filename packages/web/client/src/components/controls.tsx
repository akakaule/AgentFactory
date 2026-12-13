/** Small form controls shared by the settings screens. */

/** A row of mutually exclusive buttons (aria-pressed), labelled as one group. */
export function SegmentedControl<T extends string>({ ariaLabel, value, options, onChange }: {
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="af-dt-seg" role="group" aria-label={ariaLabel}>
      {options.map((opt) => (
        <button key={opt.value} type="button" aria-pressed={value === opt.value} onClick={() => onChange(opt.value)}>
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/** An on/off switch (role="switch"). */
export function Switch({ label, checked, disabled = false, onToggle }: { label: string; checked: boolean; disabled?: boolean; onToggle: () => void }) {
  return <button type="button" className="af-intake-switch" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={onToggle} />;
}

/** Where a setting's effective value comes from. */
export type SourceKind = 'set' | 'inherited' | 'detected' | 'default' | 'unset';

const SOURCE_LABEL: Record<SourceKind, string> = {
  set: 'Set here', inherited: 'Inherited', detected: 'Detected', default: 'Default', unset: 'Not set',
};

export function SourceBadge({ kind, testId }: { kind: SourceKind; testId?: string }) {
  return <span className={`af-src ${kind}`} data-testid={testId}>{SOURCE_LABEL[kind]}</span>;
}
