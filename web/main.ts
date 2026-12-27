import './shims'
import { bridge } from './backend'

window.bridge = bridge
void import('../src/renderer/src/main').then(async () => {
  const { connect } = await import('../src/renderer/src/actions')
  // The list of connections is loaded by the first screen.
  const { getState } = await import('../src/renderer/src/state')
  for (let i = 0; i < 100 && !getState().profiles.length; i++) await new Promise((done) => setTimeout(done, 50))
  await connect('shop')
})
