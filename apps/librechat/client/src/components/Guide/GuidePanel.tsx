import { useAtom } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { guidePanelPageAtom } from './state';
import GuideReader from './GuideReader';

/** TENANT-ONLY. The guide's page in the right panel, beside the chat (`RightPanelHost`). */
export default function GuidePanel() {
  const navigate = useNavigate();
  const [page, setPage] = useAtom(guidePanelPageAtom);
  return <GuideReader id={page} onPage={setPage} onOpenFull={() => navigate(`/guide/${page}`)} />;
}
