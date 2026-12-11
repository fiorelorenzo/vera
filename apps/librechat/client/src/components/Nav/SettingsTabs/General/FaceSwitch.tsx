import { useFaceConfig } from '~/components/Face';
import ToggleSwitch from '../ToggleSwitch';
import store from '~/store';

/**
 * The person's own switch for the root voice's face (LOR-1015), on this device. Offered only where the tenant has the face on:
 * with `features.face` off there is nothing to turn off, so the row is not drawn at all.
 */
export default function FaceSwitch() {
  const face = useFaceConfig();
  if (face === undefined) {
    return null;
  }
  return (
    <ToggleSwitch
      stateAtom={store.showFace}
      localizationKey="com_nav_show_face"
      hoverCardText="com_nav_show_face_info"
      switchId="showFace"
    />
  );
}
