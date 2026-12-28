/**
 * Mounted by the shell while the space is open and the messenger is on (`ClientModule.background`): it gives the predictors
 * the store's entities to look up read states. Who sees a public channel is the core's (ADR 0019: the members marker of its
 * audience), so nothing is sent as the space opens. It also draws the decision form (M2) and the forward dialog (M4) over
 * whatever is on screen.
 */
import { useEffect } from 'react';
import { useStore } from '@koles/client';
import { setPredictionSource } from './predictors.ts';
import { setSeenStore } from './objects.tsx';
import { DecisionDialogHost } from './decisions.tsx';
import { ForwardDialogHost } from './forward.tsx';

export function MessengerBackground() {
  const store = useStore();
  useEffect(() => {
    setPredictionSource(() => store.visible().values());
    setSeenStore(store); // D31: a discussion read anywhere is read in Objects (`slots.discussionSeen`)
    return () => {
      setPredictionSource(null);
      setSeenStore(null);
    };
  }, [store]);
  // the decision form: a message's menu may be open in any module's screen (a task's discussion too)
  return (
    <>
      <DecisionDialogHost />
      <ForwardDialogHost />
    </>
  );
}
