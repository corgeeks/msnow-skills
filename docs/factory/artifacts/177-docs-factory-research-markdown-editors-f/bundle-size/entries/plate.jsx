import { Plate, PlateContent, usePlateEditor } from 'platejs/react';
import { MarkdownPlugin } from '@platejs/markdown';
import { BoldPlugin, ItalicPlugin, H1Plugin, H2Plugin, BlockquotePlugin, CodePlugin } from '@platejs/basic-nodes/react';
import { ListPlugin } from '@platejs/list/react';
import { TablePlugin } from '@platejs/table/react';
import { CodeBlockPlugin } from '@platejs/code-block/react';
import { createRoot } from 'react-dom/client';
function A(){ const e = usePlateEditor({ plugins:[MarkdownPlugin, BoldPlugin, ItalicPlugin, H1Plugin, H2Plugin, BlockquotePlugin, CodePlugin, ListPlugin, TablePlugin, CodeBlockPlugin] }); return <Plate editor={e}><PlateContent/></Plate>; }
createRoot(document.body).render(<A/>);
