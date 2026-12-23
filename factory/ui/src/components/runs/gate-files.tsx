import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { gateFolder, type GateFolder } from '@/lib/api';
import { formatBytes } from '@/lib/format';
import { isImage } from '@/lib/gate-document';
import { cn } from '@/lib/utils';

const MAX_MIB = 20; // the daemon's limit per file

const filesOf = (t: DataTransfer | null) => [...(t?.files ?? [])];
/** The URL of a file in the folder when the daemon serves it (D-194: the item's kept folder); each path segment encoded. */
const fileUrl = (f: GateFolder, name: string) => f.base && f.base + name.split('/').map(encodeURIComponent).join('/');

/** D-124a: the files of an open human gate. Dropped, pasted or chosen files go into the folder the gate asks for; files put there another way are listed too, images shown (D-194). */
export function GateFiles({ gateId }: { gateId: number }) {
  const [folder, setFolder] = useState<GateFolder>();
  const [errors, setErrors] = useState<string[]>([]);
  const [uploading, setUploading] = useState(0);
  const [over, setOver] = useState(false);
  const zone = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const names = useRef(new Set<string>());
  const [version, setVersion] = useState(0); // a file replaced under the same name keeps its URL: the previews load again on every listing

  const show = (f: GateFolder) => { names.current = new Set(f.files.map((x) => x.name)); setFolder(f); setVersion((v) => v + 1); };
  const fail = (what: string, e: unknown) => setErrors((all) => [...all, `${what}: ${e instanceof Error ? e.message : String(e)}`]);

  const add = async (files: File[], pasted = false) => {
    setErrors([]);
    setUploading((n) => n + files.length);
    for (const file of files) {
      let name = file.name;
      // Every pasted screenshot is called image.png: number them, so the second does not replace the first.
      if (pasted && /^image\.\w+$/.test(name)) for (let n = 1; name === file.name || names.current.has(name); n++) name = `pasted-${n}.${file.name.split('.').pop()}`;
      names.current.add(name);
      try {
        if (file.size > MAX_MIB << 20) throw new Error(`larger than ${MAX_MIB} MiB`);
        show(await gateFolder.add(gateId, name, file));
      } catch (e) { fail(name, e); } finally { setUploading((n) => n - 1); }
    }
  };

  useEffect(() => {
    // Read again when the person comes back to the page: another program may have written files there meanwhile.
    const load = () => void gateFolder.read(gateId).then(show, (e) => { setErrors([]); fail('The files cannot be listed', e); });
    const onPaste = (e: ClipboardEvent) => {
      const files = filesOf(e.clipboardData);
      const target = e.target as Node;
      const mine = zone.current?.closest('[data-slot=card]')?.contains(target)
        || (target === document.body && document.querySelectorAll('[data-gate-files]').length === 1); // nothing focused, and no other gate it could be for
      if (!files.length || !mine || (target instanceof HTMLTextAreaElement && e.clipboardData?.types.includes('text/plain'))) return;
      e.preventDefault();
      void add(files, true);
    };
    // A file dropped beside the area would otherwise replace the page with that file.
    const onDrag = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      if (!zone.current?.contains(e.target as Node)) e.dataTransfer.dropEffect = 'none';
    };
    load();
    window.addEventListener('focus', load);
    window.addEventListener('dragover', onDrag);
    window.addEventListener('drop', onDrag);
    document.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('focus', load);
      window.removeEventListener('dragover', onDrag);
      window.removeEventListener('drop', onDrag);
      document.removeEventListener('paste', onPaste);
    };
  }, [gateId]);

  return (
    <div className="space-y-2" data-gate-files>
      <p className="font-medium">Files:</p>
      <div
        ref={zone} role="group" aria-label="Add files"
        className={cn('flex flex-wrap items-center gap-2 rounded border border-dashed border-muted-foreground p-4', over && 'border-solid bg-muted')}
        onDragOver={() => setOver(true)}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }}
        onDrop={(e) => { e.preventDefault(); setOver(false); void add(filesOf(e.dataTransfer)); }}
      >
        <span>Drop files here, paste them, or</span>
        <Button size="sm" variant="outline" onClick={() => input.current?.click()}>Choose files</Button>
        <input ref={input} type="file" multiple hidden onChange={(e) => { void add([...(e.target.files ?? [])]); e.target.value = ''; }} />
        <span role="status" className="text-muted-foreground">{uploading > 0 && `Adding ${uploading} file${uploading > 1 ? 's' : ''}…`}</span>
      </div>
      {errors.length > 0 && <ul role="alert" className="text-destructive">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
      {folder && (folder.files.length === 0 ? <p className="text-muted-foreground">No files yet.</p> : (
        <ul className="space-y-1">
          {folder.files.map((f) => (
            <li key={f.name} className="flex flex-wrap items-center gap-2">
              {fileUrl(folder, f.name) ? <a href={fileUrl(folder, f.name)} target="_blank" rel="noreferrer" className="break-all underline">{f.name}</a> : <span className="break-all">{f.name}</span>}
              <span className="text-muted-foreground text-xs">{formatBytes(f.size)}</span>
              {!f.name.includes('/') && (
                <Button size="xs" variant="ghost" aria-label={`Remove ${f.name}`} onClick={() => { setErrors([]); gateFolder.remove(gateId, f.name).then(show, (e) => fail(f.name, e)); }}>Remove</Button>
              )}
              {isImage(f.name) && fileUrl(folder, f.name) && <img src={`${fileUrl(folder, f.name)}?v=${version}`} alt={f.name} loading="lazy" className="basis-full max-h-64 max-w-full rounded border bg-white object-contain" />}
            </li>
          ))}
        </ul>
      ))}
    </div>
  );
}
