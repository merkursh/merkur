/**
 * @name User-controlled bypass of security check
 * @description Conditions that the user controls are not suited for making security-related decisions.
 * @kind path-problem
 * @problem.severity error
 * @security-severity 7.8
 * @precision medium
 * @id js/user-controlled-bypass
 * @tags security
 *       external/cwe/cwe-807
 *       external/cwe/cwe-290
 */

// CodeQL's query of this id, which the suite replaces, less the paths that start at a dedicated
// worker's message. The id stays so the alerts this query and the upstream one share keep their
// history.
import javascript
import semmle.javascript.security.dataflow.ConditionalBypassQuery
import ConditionalBypassFlow::PathGraph
import DedicatedWorkers

from
  ConditionalBypassFlow::PathNode source, ConditionalBypassFlow::PathNode sink,
  SensitiveAction action
where
  isTaintedGuardNodeForSensitiveAction(sink, source, action) and
  not source.getNode() instanceof DedicatedWorkerMessage and
  not isEarlyAbortGuardNode(sink, action)
select sink.getNode(), source, sink, "This condition guards a sensitive $@, but a $@ controls it.",
  action, "action", source.getNode(), "user-provided value"
