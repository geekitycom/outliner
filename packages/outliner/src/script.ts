// Comment handling. Ported from ConcordScript.
import type { Outliner } from './outliner'
import { getNodeAttributes, nodeParents } from './dom'

export class Script {
  constructor(private o: Outliner) {}

  isComment(): boolean {
    const cursor = this.o.op.getCursor()
    if (!cursor) return false
    const own = getNodeAttributes(cursor)['isComment']
    if (own !== undefined) return own === 'true'
    return nodeParents(cursor).some(
      (p) => getNodeAttributes(p)['isComment'] === 'true',
    )
  }

  makeComment(): boolean {
    return this.setComment(true)
  }

  unComment(): boolean {
    return this.setComment(false)
  }

  private setComment(on: boolean): boolean {
    const { op } = this.o
    if (op.attributes.getOne('isComment') !== String(on)) op.saveState()
    op.attributes.setOne('isComment', String(on))
    op.getCursor()?.classList.toggle('concord-comment', on)
    return true
  }

  toggleComment(): void {
    if (this.isComment()) this.unComment()
    else this.makeComment()
  }
}
