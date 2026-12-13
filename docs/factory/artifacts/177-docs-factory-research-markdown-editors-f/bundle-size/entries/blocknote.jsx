import { useCreateBlockNote } from '@blocknote/react';
import { BlockNoteView } from '@blocknote/mantine';
import { createRoot } from 'react-dom/client';
function A(){ const e = useCreateBlockNote(); return <BlockNoteView editor={e}/>; }
createRoot(document.body).render(<A/>);
