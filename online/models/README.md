# Deployment models

Model checkpoints are deployment artifacts and are intentionally excluded from Git.

For V3, copy the stable trained checkpoint to:

```text
online/models/transformer_policy_stage2e_v3.pt
```

In production, keep it outside the release checkout, for example:

```text
/opt/bismarck-online/models/transformer_policy_stage2e_v3.pt
```

Point `BISMARCK_AI_CHECKPOINT` at that immutable copy. Never point the online
service at a checkpoint file that a training process is actively updating.
