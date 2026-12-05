import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { checkForRequiredUpdate } from '../services/updatePolicy';

export default function useRequiredUpdate(check = checkForRequiredUpdate) {
  const [decision, setDecision] = useState({ required: false });
  const running = useRef(false);

  const refresh = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      setDecision(await check());
    } catch {
      setDecision(previous => previous);
    } finally {
      running.current = false;
    }
  }, [check]);

  useEffect(() => {
    refresh();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') refresh();
    });
    return () => subscription.remove();
  }, [refresh]);

  return decision;
}
