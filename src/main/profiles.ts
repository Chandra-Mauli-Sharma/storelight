import { safeStorage } from 'electron'
import { DbError } from '../core/errors'
import type { ConnectionProfile, ProfileSummary, SecretName, Secrets } from '../shared/types'
import { inFolder, JsonFile } from './store'
import { parseProfile } from './validate'

interface Stored {
  profile: ConnectionProfile
  /** Encrypted with a key held in the system keychain. */
  secrets: Partial<Record<SecretName, string>>
}

export class Profiles {
  private readonly file: JsonFile<Stored[]>

  constructor(folder: string) {
    this.file = new JsonFile<Stored[]>(inFolder(folder, 'connections.json'), [], (raw) => {
      if (!Array.isArray(raw)) throw new Error('Expected a list')
      return raw.map((item: Stored) => ({ profile: parseProfile(item.profile), secrets: item.secrets ?? {} }))
    })
  }

  private find(id: string): Stored {
    const found = this.file.get().find((s) => s.profile.id === id)
    if (!found) throw new DbError('That connection no longer exists.', { code: 'NOT_FOUND' })
    return found
  }

  private summary({ profile, secrets }: Stored): ProfileSummary {
    return { ...profile, savedSecrets: Object.keys(secrets) as SecretName[] }
  }

  list(): ProfileSummary[] {
    return this.file.get().map((s) => this.summary(s))
  }

  get(id: string): ConnectionProfile {
    return this.find(id).profile
  }

  async secrets(id: string): Promise<Secrets> {
    const stored = this.file.get().find((s) => s.profile.id === id)
    const out: Secrets = {}
    for (const [name, value] of Object.entries(stored?.secrets ?? {}) as [SecretName, string][]) {
      try {
        out[name] = (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result
      } catch {
        throw new DbError('The saved password could not be unlocked from the keychain. Edit the connection and enter it again.', { code: 'KEYCHAIN' })
      }
    }
    return out
  }

  async save(profile: ConnectionProfile, secrets: Secrets, forget: SecretName[]): Promise<ProfileSummary> {
    const all = [...this.file.get()]
    const index = all.findIndex((s) => s.profile.id === profile.id)
    const stored: Stored = { profile, secrets: { ...(index >= 0 ? all[index]!.secrets : {}) } }
    for (const name of forget) delete stored.secrets[name]
    for (const [name, value] of Object.entries(secrets) as [SecretName, string | undefined][]) {
      if (value === undefined) continue
      if (!(await canEncrypt())) {
        throw new DbError('The system keychain is not available, so the password cannot be saved. Turn off “Save password” to continue.', { code: 'KEYCHAIN' })
      }
      stored.secrets[name] = (await safeStorage.encryptStringAsync(value)).toString('base64')
    }
    if (index >= 0) all[index] = stored
    else all.push(stored)
    await this.file.set(all)
    return this.summary(stored)
  }

  async remove(id: string): Promise<void> {
    await this.file.set(this.file.get().filter((s) => s.profile.id !== id))
  }
}

export async function canEncrypt(): Promise<boolean> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return false
  // On Linux without a keyring Electron falls back to a fixed key, which protects nothing.
  return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'
}
