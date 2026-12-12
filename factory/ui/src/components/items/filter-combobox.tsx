import { Combobox, ComboboxChip, ComboboxChips, ComboboxChipsInput, ComboboxContent, ComboboxEmpty, ComboboxItem, ComboboxList, ComboboxValue, useComboboxAnchor } from '@/components/ui/combobox';
import { Stack } from '@/components/layout';

export function FilterCombobox<T extends string>({ label, options, value, onChange, display = (v) => v }: { label: string; options: readonly T[]; value: T[]; onChange: (v: T[]) => void; display?: (v: T) => string }) {
  const anchor = useComboboxAnchor();
  return (
    <Stack space="050" className="text-sm">
      <span>{label}</span>
      <Combobox multiple items={options} itemToStringLabel={display} value={value} onValueChange={onChange}>
        <ComboboxChips ref={anchor} className="w-64">
          <ComboboxValue>
            {(vals: T[]) => (
              <>
                {vals.map((v) => <ComboboxChip key={v} removeLabel={`Remove ${display(v)} from ${label}`}>{display(v)}</ComboboxChip>)}
                <ComboboxChipsInput aria-label={label} placeholder={vals.length ? '' : `Any ${label.toLowerCase()}`} />
              </>
            )}
          </ComboboxValue>
        </ComboboxChips>
        <ComboboxContent anchor={anchor}>
          <ComboboxEmpty>No matches.</ComboboxEmpty>
          <ComboboxList>{(o: T) => <ComboboxItem key={o} value={o}>{display(o)}</ComboboxItem>}</ComboboxList>
        </ComboboxContent>
      </Combobox>
    </Stack>
  );
}
