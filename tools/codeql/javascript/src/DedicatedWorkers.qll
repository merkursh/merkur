/**
 * Dedicated workers, and why their messages are not remote input.
 *
 * CodeQL takes every `message` handler on a global object for a window's, which any page holding a
 * reference to that window can post to. A dedicated worker's global has no such reference: only
 * the document that called `new Worker` can post to it, a worker script is same-origin with that
 * document, and the event's `origin` is empty, so there is nothing to compare.
 *
 * A module says it is one by typing its global, `declare const self: DedicatedWorkerGlobalScope`.
 * The statement is in the worker's own file, so a scan of only the files a change touches reads it
 * too. A shared worker, a service worker and a window have other global types and stay remote.
 */

import javascript

/** Holds if `file` types its global object as a dedicated worker's. */
predicate isDedicatedWorker(File file) {
  exists(VariableDeclarator declared, TypeAccess scope |
    declared.getFile() = file and
    declared.isAmbient() and
    declared.getBindingPattern().getName() = "self" and
    scope = declared.getTypeAnnotation() and
    scope.(LocalTypeAccess).getName() = "DedicatedWorkerGlobalScope"
  )
}

/** The event a dedicated worker's `message` handler receives. */
class DedicatedWorkerMessage extends DataFlow::ParameterNode {
  DedicatedWorkerMessage() {
    exists(PostMessageEventHandler handler |
      this = DataFlow::parameterNode(handler.getEventParameter()) and
      isDedicatedWorker(handler.getFile())
    )
  }
}
