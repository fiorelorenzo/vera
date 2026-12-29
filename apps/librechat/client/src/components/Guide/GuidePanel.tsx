import { useAtom } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { useSetRecoilState } from 'recoil';
import { guidePanelPageAtom } from './state';
import GuideReader from './GuideReader';
import store from '~/store';

/** TENANT-ONLY. The guide's page in the right panel, beside the chat (`RightPanelHost`). */
export default function GuidePanel() {
  const navigate = useNavigate();
  const [page, setPage] = useAtom(guidePanelPageAtom);
  const setPanel = useSetRecoilState(store.rightPanel);
  /* The panel closes with the chat it stood beside: it must not be there again on the way back. */
  const openFull = () => {
    setPanel(null);
    navigate(`/guide/${page}`);
  };
  return <GuideReader id={page} onPage={setPage} onOpenFull={openFull} />;
}
