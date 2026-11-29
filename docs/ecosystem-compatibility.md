# Supported composition

The RKE 0.2.0 cutover candidate supports Node >=24.15.0. CLI and MCP share the same validated operations.

- EWF 6.3.0 supplies independent engineering methodology from `skills/engineering-workflow`.
- RKE adapter 1.7.0 supplies optional runtime guidance from `.agents/skills/rke`.
- RKE's native Tasks runtime targets the independent OKF Tasks 0.2.0 reference at `e56225f13ec70380a6f840e0b5e34f9b07d1ba03`. The pinned integration checkout uses Python to compare against the reference producer. RKE's installed tasks operations use TypeScript.
- Catalogue mirrors record exact source provenance and need verification against the final cutover commit.

See the [initial candidate declaration](release-completion-status.json) and [qualification contract](release-qualification-contract.md). No published release, hosted result, automatic host selection or agent effectiveness is established by this declaration. Qualify the committed source and actual installed composition before making those claims.
