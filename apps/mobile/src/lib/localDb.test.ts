import { describe, expect, it } from 'vitest';
import { activeSessionKey, belongsToUser } from './localDb';

describe('localDb owner_user_id isolation helpers', () => {
  it('acepta únicamente ítems cuyo owner_user_id coincide con el usuario activo', () => {
    expect(belongsToUser({ owner_user_id: 'user-a' }, 'user-a')).toBe(true);
    expect(belongsToUser({ owner_user_id: 'user-a' }, 'user-b')).toBe(false);
  });

  it('rechaza ítems sin propietario o cuando no hay usuario autenticado', () => {
    expect(belongsToUser({}, 'user-a')).toBe(false);
    expect(belongsToUser({ owner_user_id: undefined }, 'user-a')).toBe(false);
    expect(belongsToUser({ owner_user_id: 'user-a' }, undefined)).toBe(false);
    expect(belongsToUser({ owner_user_id: 'user-a' }, '')).toBe(false);
    expect(belongsToUser(null, 'user-a')).toBe(false);
  });

  it('genera claves de sesión activa separadas por usuario', () => {
    const keyA = activeSessionKey('user-a');
    const keyB = activeSessionKey('user-b');
    expect(keyA).toBe('current:user-a');
    expect(keyB).toBe('current:user-b');
    expect(keyA).not.toBe(keyB);
  });
});
