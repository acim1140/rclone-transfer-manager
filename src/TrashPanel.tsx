import { useEffect, useState } from "react";
import { call, errorText } from "./api";
import { useI18n } from "./i18n";
import { FileKindIcon } from "./FileKindIcon";
import { Modal } from "./ui";
type Entry = { id: string; name: string; mimeType: string; size?: string };
type Page = { files: Entry[]; nextPageToken?: string };
export function TrashPanel({ remote, locked, onChanged }: { remote: string; locked: boolean; onChanged: () => void }) {
  const { indonesian } = useI18n();
  const [page,setPage] = useState<Page>({files:[]});
  const [token,setToken] = useState<string | undefined>();
  const [revision,setRevision] = useState(0);
  const [selected,setSelected] = useState<string[]>([]);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [pending,setPending] = useState<string[] | null>(null);
  const [mutationError,setMutationError] = useState("");
  useEffect(() => {
    let live = true;
    setBusy(true); setSelected([]); setError("");
    call<Page>("trash_list",{remote,pageToken:token ?? null}).then(value => {if(live)setPage(value);}).catch(e=>{if(live){setPage({files:[]});setError(errorText(e));}}).finally(()=>{if(live)setBusy(false);});
    return ()=>{live=false;};
  },[remote,token,revision]);
  async function change(permanent: boolean) {
    if(busy || locked || !selected.length)return;
    if(permanent && !pending)return;
    const ids = permanent ? pending! : selected;
    setMutationError("");
    setBusy(true);setError("");
    try {await call("trash_change",{remote,ids,permanent,confirmed:permanent});}
    catch(e){setMutationError(errorText(e));}
    finally{setPending(null);setSelected([]);setToken(undefined);setRevision(n=>n+1);onChanged();}
  }
  return <div className="page-scroll">
    <p>{indonesian ? "Sampah file milik akun aktif. Selesaikan transfer sebelum mengubah sampah." : "Trash owned by the active account. Finish transfers before changing Trash."}</p>
    <div className="page-actions">
      <button disabled={busy} onClick={()=>{setToken(undefined);setRevision(n=>n+1);}}>{indonesian?"Muat ulang":"Refresh"}</button>
      <button disabled={busy||locked||!selected.length} onClick={()=>void change(false)}>{indonesian?"Pulihkan":"Restore"} ({selected.length})</button>
      <button className="danger" disabled={busy||locked||!selected.length} onClick={()=>setPending([...selected])}>{indonesian?"Hapus permanen":"Delete permanently"}</button>
      <label><input type="checkbox" disabled={busy||!page.files.length} checked={page.files.length>0&&selected.length===page.files.length} onChange={e=>setSelected(e.target.checked?page.files.map(f=>f.id):[])} /> {indonesian?"Pilih halaman":"Select page"}</label>
    </div>
    {mutationError&&<p role="alert" className="danger-text">{mutationError}</p>}
    {pending && <Modal title={indonesian?"Hapus permanen?":"Delete permanently?"} busy={busy} onClose={()=>setPending(null)}><p>{pending.length} {indonesian?"item akan dihapus permanen dari Google Drive. Folder beserta isinya dapat ikut terhapus. Tindakan ini tidak dapat dibatalkan.":"items will be permanently deleted from Google Drive. Folder contents may also be deleted. This cannot be undone."}</p><div className="dialog-actions"><button disabled={busy} onClick={()=>setPending(null)}>{indonesian?"Batal":"Cancel"}</button><button className="danger" disabled={busy||locked} onClick={()=>void change(true)}>{indonesian?"Hapus permanen":"Delete permanently"}</button></div></Modal>}
    {error&&<p role="alert" className="danger-text">{error}</p>}
    {busy&&<p>{indonesian?"Memproses…":"Working…"}</p>}
    {!busy&&!page.files.length&&!error&&<p>{indonesian?"Sampah kosong":"Trash is empty"}</p>}
    {page.files.map(f=><label className="trash-entry" key={f.id}><input type="checkbox" disabled={busy} checked={selected.includes(f.id)} onChange={e=>setSelected(old=>e.target.checked?[...old,f.id]:old.filter(id=>id!==f.id))}/><FileKindIcon name={f.name} mime={f.mimeType} directory={f.mimeType==="application/vnd.google-apps.folder"}/><strong>{f.name}</strong></label>)}
    <div className="page-actions"><button disabled={busy||!token} onClick={()=>setToken(undefined)}>{indonesian?"Halaman pertama":"First page"}</button><button disabled={busy||!page.nextPageToken} onClick={()=>setToken(page.nextPageToken)}>{indonesian?"Berikutnya":"Next"}</button></div>
  </div>;
}
