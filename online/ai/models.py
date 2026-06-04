#!/usr/bin/env python3
"""Reusable neural modules for RL Tensor v3 experiments.

The Transformer block exposes attention and FFN switches so later ablations can
measure each component without rewriting the training scripts.
"""

from __future__ import annotations

import math

import torch
import torch.nn as nn
import torch.nn.functional as F

from rl_tensor_v3 import ACTIONS, C, H, W


class SpatialCnnEncoder(nn.Module):
    def __init__(self, in_channels: int = C, hidden: int = 128, out_channels: int = 96, embed_dim: int = 256):
        super().__init__()
        self.conv1 = nn.Conv2d(in_channels, hidden, kernel_size=3, padding=1)
        self.conv2 = nn.Conv2d(hidden, hidden, kernel_size=3, padding=1)
        self.conv3 = nn.Conv2d(hidden, out_channels, kernel_size=3, padding=1)
        self.proj = nn.Sequential(
            nn.Flatten(),
            nn.Linear(out_channels * H * W, 512),
            nn.ReLU(),
            nn.Linear(512, embed_dim),
            nn.ReLU(),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = F.relu(self.conv1(x))
        x = F.relu(self.conv2(x))
        x = F.relu(self.conv3(x))
        return self.proj(x)


class NaiveCnnPolicyValue(nn.Module):
    def __init__(self, embed_dim: int = 256):
        super().__init__()
        self.encoder = SpatialCnnEncoder(embed_dim=embed_dim)
        self.policy = nn.Linear(embed_dim, ACTIONS)
        self.value = nn.Linear(embed_dim, 1)

    def forward(self, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        z = self.encoder(x)
        return self.policy(z), self.value(z).squeeze(-1)


class CnnWinRate(nn.Module):
    def __init__(self, embed_dim: int = 256):
        super().__init__()
        self.encoder = SpatialCnnEncoder(embed_dim=embed_dim)
        self.win_logit = nn.Linear(embed_dim, 1)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        z = self.encoder(x)
        return self.win_logit(z).squeeze(-1)


class SinusoidalPositionEncoding(nn.Module):
    def __init__(self, max_len: int, dim: int):
        super().__init__()
        pe = torch.zeros(max_len, dim)
        position = torch.arange(0, max_len, dtype=torch.float32).unsqueeze(1)
        div_term = torch.exp(torch.arange(0, dim, 2, dtype=torch.float32) * (-math.log(10000.0) / dim))
        pe[:, 0::2] = torch.sin(position * div_term)
        pe[:, 1::2] = torch.cos(position * div_term[: pe[:, 1::2].shape[1]])
        self.register_buffer("pe", pe.unsqueeze(0), persistent=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return x + self.pe[:, : x.shape[1]]


class AblationTransformerBlock(nn.Module):
    def __init__(
        self,
        dim: int,
        heads: int,
        ffn_dim: int,
        dropout: float,
        use_self_attention: bool = True,
        use_ffn: bool = True,
        norm_style: str = "post",
    ):
        super().__init__()
        self.use_self_attention = use_self_attention
        self.use_ffn = use_ffn
        self.norm_style = norm_style
        self.attn = nn.MultiheadAttention(dim, heads, dropout=dropout, batch_first=True)
        self.attn_norm = nn.LayerNorm(dim)
        self.ffn = nn.Sequential(
            nn.Linear(dim, ffn_dim),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(ffn_dim, dim),
        )
        self.ffn_norm = nn.LayerNorm(dim)
        self.dropout = nn.Dropout(dropout)

    def forward(
        self,
        x: torch.Tensor,
        valid_mask: torch.Tensor | None = None,
        attention_bias: torch.Tensor | None = None,
    ) -> torch.Tensor:
        key_padding_mask = None if valid_mask is None else ~valid_mask.bool()
        attn_mask = None
        if attention_bias is not None:
            if key_padding_mask is not None:
                float_padding_mask = x.new_zeros(key_padding_mask.shape)
                key_padding_mask = float_padding_mask.masked_fill(key_padding_mask, float("-inf"))
            attn_mask = attention_bias.unsqueeze(0).expand(x.shape[0], -1, -1, -1)
            attn_mask = attn_mask.reshape(x.shape[0] * attention_bias.shape[0], x.shape[1], x.shape[1])
        if self.norm_style == "pre":
            if self.use_self_attention:
                attn_in = self.attn_norm(x)
                attn_out, _ = self.attn(
                    attn_in, attn_in, attn_in,
                    key_padding_mask=key_padding_mask,
                    attn_mask=attn_mask,
                    need_weights=False,
                )
                x = x + self.dropout(attn_out)
            if self.use_ffn:
                x = x + self.dropout(self.ffn(self.ffn_norm(x)))
            return x

        if self.use_self_attention:
            attn_out, _ = self.attn(
                x, x, x,
                key_padding_mask=key_padding_mask,
                attn_mask=attn_mask,
                need_weights=False,
            )
            x = self.attn_norm(x + self.dropout(attn_out))
        if self.use_ffn:
            x = self.ffn_norm(x + self.dropout(self.ffn(x)))
        return x


class Learned2DRelativePositionBias(nn.Module):
    """Shared per-head relative bias indexed by rectangular row/column offsets."""

    def __init__(self, height: int, width: int, heads: int):
        super().__init__()
        self.height = height
        self.width = width
        self.heads = heads
        self.table = nn.Parameter(torch.zeros((2 * height - 1) * (2 * width - 1), heads))

        rows = torch.arange(height)
        cols = torch.arange(width)
        coords = torch.stack(torch.meshgrid(rows, cols, indexing="ij")).flatten(1)
        relative = coords[:, :, None] - coords[:, None, :]
        relative[0] += height - 1
        relative[1] += width - 1
        relative_index = relative[0] * (2 * width - 1) + relative[1]
        self.register_buffer("relative_index", relative_index.long(), persistent=False)
        nn.init.trunc_normal_(self.table, std=0.02)

    def forward(self) -> torch.Tensor:
        return self.table[self.relative_index].permute(2, 0, 1)


class FactorizedGridTransformerBlock(nn.Module):
    """Pre-LN spatial attention, temporal attention, then FFN."""

    def __init__(
        self,
        dim: int,
        heads: int,
        ffn_dim: int,
        dropout: float,
        use_spatial_attention: bool = True,
        use_temporal_attention: bool = True,
        use_ffn: bool = True,
    ):
        super().__init__()
        self.heads = heads
        self.use_spatial_attention = use_spatial_attention
        self.use_temporal_attention = use_temporal_attention
        self.use_ffn = use_ffn
        self.spatial_norm = nn.LayerNorm(dim)
        self.spatial_attn = nn.MultiheadAttention(dim, heads, dropout=dropout, batch_first=True)
        self.temporal_norm = nn.LayerNorm(dim)
        self.temporal_attn = nn.MultiheadAttention(dim, heads, dropout=dropout, batch_first=True)
        self.ffn_norm = nn.LayerNorm(dim)
        self.ffn = nn.Sequential(
            nn.Linear(dim, ffn_dim),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(ffn_dim, dim),
        )
        self.dropout = nn.Dropout(dropout)

    @staticmethod
    def _masked(cells: torch.Tensor, history_valid: torch.Tensor, cell_valid: torch.Tensor) -> torch.Tensor:
        valid = history_valid[:, :, None] & cell_valid[:, None, :]
        return cells * valid.unsqueeze(-1).to(cells.dtype)

    def forward(
        self,
        cells: torch.Tensor,
        history_valid: torch.Tensor,
        cell_valid: torch.Tensor,
        spatial_bias: torch.Tensor | None = None,
    ) -> torch.Tensor:
        bsz, seq, cell_count, dim = cells.shape

        if self.use_spatial_attention:
            spatial_in = self.spatial_norm(cells).reshape(bsz * seq, cell_count, dim)
            spatial_padding = (
                ~cell_valid[:, None, :]
                .expand(bsz, seq, cell_count)
                .reshape(bsz * seq, cell_count)
            )
            attn_mask = None
            key_padding_mask: torch.Tensor = spatial_padding
            if spatial_bias is not None:
                attn_mask = (
                    spatial_bias.to(dtype=spatial_in.dtype).unsqueeze(0)
                    .expand(bsz * seq, -1, -1, -1)
                    .reshape(bsz * seq * self.heads, cell_count, cell_count)
                )
                key_padding_mask = spatial_in.new_zeros(spatial_padding.shape).masked_fill(
                    spatial_padding, float("-inf")
                )
            spatial_out, _ = self.spatial_attn(
                spatial_in,
                spatial_in,
                spatial_in,
                key_padding_mask=key_padding_mask,
                attn_mask=attn_mask,
                need_weights=False,
            )
            cells = cells + self.dropout(spatial_out.reshape(bsz, seq, cell_count, dim))
            cells = self._masked(cells, history_valid, cell_valid)

        if self.use_temporal_attention:
            temporal_in = self.temporal_norm(cells).permute(0, 2, 1, 3).reshape(bsz * cell_count, seq, dim)
            safe_history = history_valid.clone()
            empty_history = ~safe_history.any(dim=1)
            if empty_history.any():
                safe_history[empty_history, -1] = True
            temporal_padding = (
                ~safe_history[:, None, :]
                .expand(bsz, cell_count, seq)
                .reshape(bsz * cell_count, seq)
            )
            temporal_out, _ = self.temporal_attn(
                temporal_in,
                temporal_in,
                temporal_in,
                key_padding_mask=temporal_padding,
                need_weights=False,
            )
            temporal_out = temporal_out.reshape(bsz, cell_count, seq, dim).permute(0, 2, 1, 3)
            cells = cells + self.dropout(temporal_out)
            cells = self._masked(cells, history_valid, cell_valid)

        if self.use_ffn:
            cells = cells + self.dropout(self.ffn(self.ffn_norm(cells)))
            cells = self._masked(cells, history_valid, cell_valid)
        return cells


class HistoryTransformerEncoder(nn.Module):
    def __init__(
        self,
        history: int,
        embed_dim: int = 256,
        layers: int = 2,
        heads: int = 4,
        ffn_dim: int = 512,
        dropout: float = 0.1,
        use_self_attention: bool = True,
        use_ffn: bool = True,
    ):
        super().__init__()
        self.history = history
        self.spatial = SpatialCnnEncoder(embed_dim=embed_dim)
        self.pos = SinusoidalPositionEncoding(history, embed_dim)
        self.blocks = nn.ModuleList(
            AblationTransformerBlock(
                embed_dim,
                heads,
                ffn_dim,
                dropout,
                use_self_attention=use_self_attention,
                use_ffn=use_ffn,
            )
            for _ in range(layers)
        )

    def forward(self, x: torch.Tensor, history_mask: torch.Tensor | None = None) -> torch.Tensor:
        bsz, seq, channels, height, width = x.shape
        z = self.spatial(x.reshape(bsz * seq, channels, height, width)).reshape(bsz, seq, -1)
        z = self.pos(z)
        for block in self.blocks:
            z = block(z, history_mask)
        return z[:, -1]


class TransformerWinRate(nn.Module):
    def __init__(
        self,
        history: int = 8,
        embed_dim: int = 256,
        layers: int = 2,
        heads: int = 4,
        ffn_dim: int = 512,
        dropout: float = 0.1,
        use_self_attention: bool = True,
        use_ffn: bool = True,
    ):
        super().__init__()
        self.encoder = HistoryTransformerEncoder(
            history,
            embed_dim=embed_dim,
            layers=layers,
            heads=heads,
            ffn_dim=ffn_dim,
            dropout=dropout,
            use_self_attention=use_self_attention,
            use_ffn=use_ffn,
        )
        self.win_logit = nn.Linear(embed_dim, 1)

    def forward(self, x: torch.Tensor, history_mask: torch.Tensor | None = None) -> torch.Tensor:
        z = self.encoder(x, history_mask)
        return self.win_logit(z).squeeze(-1)


class TransformerPolicyValue(nn.Module):
    def __init__(
        self,
        history: int = 8,
        embed_dim: int = 256,
        layers: int = 2,
        heads: int = 4,
        ffn_dim: int = 512,
        dropout: float = 0.1,
        use_self_attention: bool = True,
        use_ffn: bool = True,
    ):
        super().__init__()
        self.encoder = HistoryTransformerEncoder(
            history,
            embed_dim=embed_dim,
            layers=layers,
            heads=heads,
            ffn_dim=ffn_dim,
            dropout=dropout,
            use_self_attention=use_self_attention,
            use_ffn=use_ffn,
        )
        self.policy = nn.Linear(embed_dim, ACTIONS)
        self.value = nn.Linear(embed_dim, 1)

    def forward(self, x: torch.Tensor, history_mask: torch.Tensor | None = None) -> tuple[torch.Tensor, torch.Tensor]:
        z = self.encoder(x, history_mask)
        return self.policy(z), self.value(z).squeeze(-1)


class GridTransformerPolicyValue(nn.Module):
    """Raw-grid Transformer policy/value model.

    This model keeps every board cell as an attention token. The input
    `[B, history, 128, 8, 6]` becomes `history * 8 * 6` tokens, so Q/K/V can
    exchange information between distant cells such as D8, F7, convoy lanes,
    patrol ships, and air-search targets.
    """

    def __init__(
        self,
        history: int = 8,
        embed_dim: int = 192,
        layers: int = 4,
        heads: int = 6,
        ffn_dim: int = 512,
        dropout: float = 0.1,
        use_self_attention: bool = True,
        use_ffn: bool = True,
    ):
        super().__init__()
        self.history = history
        self.embed_dim = embed_dim
        self.cell_embed = nn.Linear(C, embed_dim)
        self.time_pos = nn.Embedding(history, embed_dim)
        self.row_pos = nn.Embedding(H, embed_dim)
        self.col_pos = nn.Embedding(W, embed_dim)
        self.cls = nn.Parameter(torch.zeros(1, 1, embed_dim))
        self.blocks = nn.ModuleList(
            AblationTransformerBlock(
                embed_dim,
                heads,
                ffn_dim,
                dropout,
                use_self_attention=use_self_attention,
                use_ffn=use_ffn,
            )
            for _ in range(layers)
        )
        self.map_head = nn.Linear(embed_dim, 2)
        self.special_head = nn.Linear(embed_dim, 3)
        self.value = nn.Linear(embed_dim, 1)
        nn.init.normal_(self.cls, std=0.02)

    def forward(self, x: torch.Tensor, history_mask: torch.Tensor | None = None) -> tuple[torch.Tensor, torch.Tensor]:
        bsz, seq, channels, height, width = x.shape
        if height != H or width != W:
            raise ValueError(f"bad grid shape {(height, width)}, expected {(H, W)}")

        cells = x.permute(0, 1, 3, 4, 2).contiguous()
        z = self.cell_embed(cells).reshape(bsz, seq, H * W, self.embed_dim)

        device = x.device
        t_idx = torch.arange(seq, device=device).clamp_max(self.history - 1)
        r_idx = torch.arange(H, device=device)
        c_idx = torch.arange(W, device=device)
        spatial_pos = (
            self.row_pos(r_idx).view(1, 1, H, 1, self.embed_dim)
            + self.col_pos(c_idx).view(1, 1, 1, W, self.embed_dim)
        ).reshape(1, 1, H * W, self.embed_dim)
        z = z + self.time_pos(t_idx).view(1, seq, 1, self.embed_dim) + spatial_pos
        z = z.reshape(bsz, seq * H * W, self.embed_dim)

        cls = self.cls.expand(bsz, -1, -1)
        z = torch.cat([cls, z], dim=1)
        valid_mask = None
        if history_mask is not None:
            valid_cells = history_mask.bool().unsqueeze(-1).expand(-1, -1, H * W).reshape(bsz, seq * H * W)
            valid_cls = torch.ones((bsz, 1), dtype=torch.bool, device=device)
            valid_mask = torch.cat([valid_cls, valid_cells], dim=1)

        for block in self.blocks:
            z = block(z, valid_mask)

        global_z = z[:, 0]
        last_cells = z[:, 1 + (seq - 1) * H * W : 1 + seq * H * W]
        map_logits = self.map_head(last_cells).reshape(bsz, H * W, 2)

        logits = x.new_full((bsz, ACTIONS), -1e4)
        logits[:, 0:48] = map_logits[:, :, 0]
        logits[:, 48:96] = map_logits[:, :, 1]
        logits[:, 96:99] = self.special_head(global_z)
        return logits, self.value(global_z).squeeze(-1)


class GridTransformerPolicyValueV2(nn.Module):
    """Pre-LN slot-aware raw-grid Transformer policy/value model."""

    def __init__(
        self,
        history: int = 8,
        embed_dim: int = 192,
        layers: int = 4,
        heads: int = 6,
        ffn_dim: int = 512,
        dropout: float = 0.1,
        use_self_attention: bool = True,
        use_ffn: bool = True,
    ):
        super().__init__()
        self.history = history
        self.embed_dim = embed_dim
        self.cell_embed = nn.Linear(C, embed_dim)
        self.time_pos = nn.Embedding(history, embed_dim)
        self.row_pos = nn.Embedding(H, embed_dim)
        self.col_pos = nn.Embedding(W, embed_dim)
        self.slot_pos = nn.Embedding(16, embed_dim)
        self.cls = nn.Parameter(torch.zeros(1, 1, embed_dim))
        self.blocks = nn.ModuleList(
            AblationTransformerBlock(
                embed_dim,
                heads,
                ffn_dim,
                dropout,
                use_self_attention=use_self_attention,
                use_ffn=use_ffn,
                norm_style="pre",
            )
            for _ in range(layers)
        )
        self.final_norm = nn.LayerNorm(embed_dim)
        self.map_head = nn.Sequential(
            nn.LayerNorm(embed_dim),
            nn.Linear(embed_dim, 2),
        )
        self.special_head = nn.Sequential(
            nn.LayerNorm(embed_dim),
            nn.Linear(embed_dim, 3),
        )
        self.value = nn.Sequential(
            nn.LayerNorm(embed_dim),
            nn.Linear(embed_dim, 1),
        )
        nn.init.normal_(self.cls, std=0.02)

    def encode_grid(self, x: torch.Tensor, history_mask: torch.Tensor | None = None) -> tuple[torch.Tensor, torch.Tensor]:
        bsz, seq, channels, height, width = x.shape
        if height != H or width != W:
            raise ValueError(f"bad grid shape {(height, width)}, expected {(H, W)}")

        cells = x.permute(0, 1, 3, 4, 2).contiguous()
        z = self.cell_embed(cells).reshape(bsz, seq, H * W, self.embed_dim)

        device = x.device
        t_idx = torch.arange(seq, device=device).clamp_max(self.history - 1)
        r_idx = torch.arange(H, device=device)
        c_idx = torch.arange(W, device=device)
        spatial_pos = (
            self.row_pos(r_idx).view(1, 1, H, 1, self.embed_dim)
            + self.col_pos(c_idx).view(1, 1, 1, W, self.embed_dim)
        ).reshape(1, 1, H * W, self.embed_dim)
        z = z + self.time_pos(t_idx).view(1, seq, 1, self.embed_dim) + spatial_pos
        z = z.reshape(bsz, seq * H * W, self.embed_dim)

        cls = self.cls.expand(bsz, -1, -1)
        z = torch.cat([cls, z], dim=1)
        valid_mask = None
        if history_mask is not None:
            valid_cells = history_mask.bool().unsqueeze(-1).expand(-1, -1, H * W).reshape(bsz, seq * H * W)
            valid_cls = torch.ones((bsz, 1), dtype=torch.bool, device=device)
            valid_mask = torch.cat([valid_cls, valid_cells], dim=1)

        for block in self.blocks:
            z = block(z, valid_mask)
        z = self.final_norm(z)
        global_z = z[:, 0]
        last_cells = z[:, 1 + (seq - 1) * H * W : 1 + seq * H * W]
        return global_z, last_cells

    def logits_for_slot(self, global_z: torch.Tensor, cells: torch.Tensor, slot: torch.Tensor) -> torch.Tensor:
        slot_z = self.slot_pos(slot.clamp(0, 15).long())
        slot_cells = cells + slot_z.unsqueeze(1)
        map_logits = self.map_head(slot_cells).reshape(cells.shape[0], H * W, 2)

        logits = cells.new_full((cells.shape[0], ACTIONS), -1e4)
        logits[:, 0:48] = map_logits[:, :, 0]
        logits[:, 48:96] = map_logits[:, :, 1]
        logits[:, 96:99] = self.special_head(global_z + slot_z)
        return logits

    def forward(
        self,
        x: torch.Tensor,
        history_mask: torch.Tensor | None = None,
        slot: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        global_z, cells = self.encode_grid(x, history_mask)
        if slot is None:
            slot = torch.full((x.shape[0],), 15, dtype=torch.long, device=x.device)
        logits = self.logits_for_slot(global_z, cells, slot)
        return logits, self.value(global_z).squeeze(-1)


class GridTransformerPolicyValueV3(nn.Module):
    """Pre-LN raw-grid Transformer with slot token and legal-action conditioning."""

    def __init__(
        self,
        history: int = 8,
        embed_dim: int = 192,
        layers: int = 4,
        heads: int = 6,
        ffn_dim: int = 512,
        dropout: float = 0.1,
        use_self_attention: bool = True,
        use_ffn: bool = True,
    ):
        super().__init__()
        self.history = history
        self.embed_dim = embed_dim
        self.cell_embed = nn.Linear(C, embed_dim)
        self.time_pos = nn.Embedding(history, embed_dim)
        self.row_pos = nn.Embedding(H, embed_dim)
        self.col_pos = nn.Embedding(W, embed_dim)
        self.slot_pos = nn.Embedding(16, embed_dim)
        self.legal_map_embed = nn.Linear(2, embed_dim)
        self.legal_special_embed = nn.Linear(3, embed_dim)
        self.cls = nn.Parameter(torch.zeros(1, 1, embed_dim))
        self.blocks = nn.ModuleList(
            AblationTransformerBlock(
                embed_dim,
                heads,
                ffn_dim,
                dropout,
                use_self_attention=use_self_attention,
                use_ffn=use_ffn,
                norm_style="pre",
            )
            for _ in range(layers)
        )
        self.final_norm = nn.LayerNorm(embed_dim)
        self.map_head = nn.Sequential(nn.LayerNorm(embed_dim), nn.Linear(embed_dim, 2))
        self.special_head = nn.Sequential(nn.LayerNorm(embed_dim), nn.Linear(embed_dim, 3))
        self.value = nn.Sequential(nn.LayerNorm(embed_dim), nn.Linear(embed_dim, 1))
        nn.init.normal_(self.cls, std=0.02)

    def forward(
        self,
        x: torch.Tensor,
        history_mask: torch.Tensor | None = None,
        slot: torch.Tensor | None = None,
        action_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        bsz, seq, channels, height, width = x.shape
        if height != H or width != W:
            raise ValueError(f"bad grid shape {(height, width)}, expected {(H, W)}")
        device = x.device
        if slot is None:
            slot = torch.full((bsz,), 15, dtype=torch.long, device=device)
        slot = slot.clamp(0, 15).long()

        cells = x.permute(0, 1, 3, 4, 2).contiguous()
        z = self.cell_embed(cells).reshape(bsz, seq, H * W, self.embed_dim)

        t_idx = torch.arange(seq, device=device).clamp_max(self.history - 1)
        r_idx = torch.arange(H, device=device)
        c_idx = torch.arange(W, device=device)
        spatial_pos = (
            self.row_pos(r_idx).view(1, 1, H, 1, self.embed_dim)
            + self.col_pos(c_idx).view(1, 1, 1, W, self.embed_dim)
        ).reshape(1, 1, H * W, self.embed_dim)
        z = z + self.time_pos(t_idx).view(1, seq, 1, self.embed_dim) + spatial_pos
        z = z.reshape(bsz, seq * H * W, self.embed_dim)

        cls = self.cls.expand(bsz, -1, -1)
        slot_token = self.slot_pos(slot).unsqueeze(1)
        z = torch.cat([cls, slot_token, z], dim=1)
        valid_mask = None
        if history_mask is not None:
            valid_cells = history_mask.bool().unsqueeze(-1).expand(-1, -1, H * W).reshape(bsz, seq * H * W)
            valid_prefix = torch.ones((bsz, 2), dtype=torch.bool, device=device)
            valid_mask = torch.cat([valid_prefix, valid_cells], dim=1)

        for block in self.blocks:
            z = block(z, valid_mask)
        z = self.final_norm(z)

        global_z = z[:, 0]
        slot_z = z[:, 1]
        last_cells = z[:, 2 + (seq - 1) * H * W : 2 + seq * H * W]

        if action_mask is not None:
            legal = action_mask.float()
            legal_map = torch.stack([legal[:, 0:48], legal[:, 48:96]], dim=-1)
            last_cells = last_cells + self.legal_map_embed(legal_map)
            legal_special = legal[:, 96:99]
            slot_z = slot_z + self.legal_special_embed(legal_special)

        map_logits = self.map_head(last_cells).reshape(bsz, H * W, 2)
        logits = x.new_full((bsz, ACTIONS), -1e4)
        logits[:, 0:48] = map_logits[:, :, 0]
        logits[:, 48:96] = map_logits[:, :, 1]
        logits[:, 96:99] = self.special_head(slot_z)
        return logits, self.value(global_z).squeeze(-1)


class GridTransformerPolicyValueV4(nn.Module):
    """Factorized raw-grid Transformer with ordinary 2D spatial improvements."""

    def __init__(
        self,
        history: int = 8,
        embed_dim: int = 192,
        layers: int = 4,
        heads: int = 6,
        ffn_dim: int = 512,
        dropout: float = 0.1,
        use_self_attention: bool = True,
        use_ffn: bool = True,
        use_spatial_attention: bool = True,
        use_temporal_attention: bool = True,
        use_relative_position_bias: bool = True,
        use_invalid_cell_mask: bool = True,
        use_legal_action_context: bool = True,
    ):
        super().__init__()
        self.history = history
        self.embed_dim = embed_dim
        self.use_invalid_cell_mask = use_invalid_cell_mask
        self.use_legal_action_context = use_legal_action_context
        default_valid_cells = torch.zeros(H * W, dtype=torch.bool)
        default_valid_cells[
            [2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22,
             23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 37, 38, 39, 40, 41, 45]
        ] = True
        self.register_buffer("default_valid_cells", default_valid_cells, persistent=False)
        self.cell_embed = nn.Linear(C, embed_dim)
        self.time_pos = nn.Embedding(history, embed_dim)
        self.row_pos = nn.Embedding(H, embed_dim)
        self.col_pos = nn.Embedding(W, embed_dim)
        self.slot_pos = nn.Embedding(16, embed_dim)
        self.legal_map_embed = nn.Linear(2, embed_dim)
        self.legal_special_embed = nn.Linear(3, embed_dim)
        self.cls = nn.Parameter(torch.zeros(1, embed_dim))
        self.spatial_relative_bias = (
            Learned2DRelativePositionBias(H, W, heads) if use_relative_position_bias else None
        )
        self.blocks = nn.ModuleList(
            FactorizedGridTransformerBlock(
                embed_dim,
                heads,
                ffn_dim,
                dropout,
                use_spatial_attention=use_self_attention and use_spatial_attention,
                use_temporal_attention=use_self_attention and use_temporal_attention,
                use_ffn=use_ffn,
            )
            for _ in range(layers)
        )
        self.final_norm = nn.LayerNorm(embed_dim)
        self.global_norm = nn.LayerNorm(embed_dim)
        self.slot_norm = nn.LayerNorm(embed_dim)
        self.map_head = nn.Sequential(nn.LayerNorm(embed_dim), nn.Linear(embed_dim, 2))
        self.special_head = nn.Sequential(nn.LayerNorm(embed_dim), nn.Linear(embed_dim, 3))
        self.value = nn.Sequential(nn.LayerNorm(embed_dim), nn.Linear(embed_dim, 1))
        nn.init.normal_(self.cls, std=0.02)

    def _valid_cells(self, x: torch.Tensor) -> torch.Tensor:
        if not self.use_invalid_cell_mask:
            return torch.ones((x.shape[0], H * W), dtype=torch.bool, device=x.device)
        valid = x[:, -1, 0].reshape(x.shape[0], H * W) > 0.5
        empty = ~valid.any(dim=1)
        if empty.any():
            valid[empty] = self.default_valid_cells
        return valid

    @staticmethod
    def _masked_mean(cells: torch.Tensor, valid: torch.Tensor, dims: tuple[int, ...]) -> torch.Tensor:
        weights = valid.to(cells.dtype)
        while weights.ndim < cells.ndim:
            weights = weights.unsqueeze(-1)
        numerator = (cells * weights).sum(dim=dims)
        denominator = weights.sum(dim=dims).clamp_min(1.0)
        return numerator / denominator

    def _embed_grid(self, x: torch.Tensor) -> torch.Tensor:
        bsz, seq, _, height, width = x.shape
        if height != H or width != W:
            raise ValueError(f"bad grid shape {(height, width)}, expected {(H, W)}")
        cells = x.permute(0, 1, 3, 4, 2).contiguous()
        z = self.cell_embed(cells).reshape(bsz, seq, H * W, self.embed_dim)
        t_idx = torch.arange(seq, device=x.device).clamp_max(self.history - 1)
        r_idx = torch.arange(H, device=x.device)
        c_idx = torch.arange(W, device=x.device)
        spatial_pos = (
            self.row_pos(r_idx).view(1, 1, H, 1, self.embed_dim)
            + self.col_pos(c_idx).view(1, 1, 1, W, self.embed_dim)
        ).reshape(1, 1, H * W, self.embed_dim)
        return z + self.time_pos(t_idx).view(1, seq, 1, self.embed_dim) + spatial_pos

    def _condition_current_actions(
        self,
        cells: torch.Tensor,
        slot_z: torch.Tensor,
        action_mask: torch.Tensor | None,
        cell_valid: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        current_context = slot_z.unsqueeze(1).expand(-1, H * W, -1)
        legal_special_z = torch.zeros_like(slot_z)
        if self.use_legal_action_context and action_mask is not None:
            legal = action_mask.float()
            legal_map = torch.stack([legal[:, 0:48], legal[:, 48:96]], dim=-1)
            legal_special_z = self.legal_special_embed(legal[:, 96:99])
            current_context = current_context + self.legal_map_embed(legal_map) + legal_special_z.unsqueeze(1)
        cells = cells.clone()
        cells[:, -1] = cells[:, -1] + current_context * cell_valid.unsqueeze(-1).to(cells.dtype)
        return cells, legal_special_z

    def encode_state(
        self,
        x: torch.Tensor,
        history_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        bsz, seq = x.shape[:2]
        if history_mask is None:
            history_mask = torch.ones((bsz, seq), dtype=torch.bool, device=x.device)
        else:
            history_mask = history_mask.bool()
        cell_valid = self._valid_cells(x)

        cells = self._embed_grid(x)
        cells = FactorizedGridTransformerBlock._masked(cells, history_mask, cell_valid)
        spatial_bias = self.spatial_relative_bias() if self.spatial_relative_bias is not None else None

        for block in self.blocks[:-1]:
            cells = block(cells, history_mask, cell_valid, spatial_bias)
        return cells, history_mask, cell_valid

    def encode_grid(
        self,
        x: torch.Tensor,
        history_mask: torch.Tensor | None = None,
        slot: torch.Tensor | None = None,
        action_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        bsz = x.shape[0]
        if slot is None:
            slot = torch.full((bsz,), 15, dtype=torch.long, device=x.device)
        slot_z = self.slot_pos(slot.clamp(0, 15).long())
        cells, history_mask, cell_valid = self.encode_state(x, history_mask)
        spatial_bias = self.spatial_relative_bias() if self.spatial_relative_bias is not None else None
        cells, legal_special_z = self._condition_current_actions(cells, slot_z, action_mask, cell_valid)
        for block in self.blocks[-1:]:
            cells = block(cells, history_mask, cell_valid, spatial_bias)
        cells = self.final_norm(cells)
        cells = FactorizedGridTransformerBlock._masked(cells, history_mask, cell_valid)

        full_valid = history_mask[:, :, None] & cell_valid[:, None, :]
        global_pool = self._masked_mean(cells, full_valid, dims=(1, 2))
        last_pool = self._masked_mean(cells[:, -1], cell_valid, dims=(1,))
        global_z = self.global_norm(global_pool + self.cls.expand(bsz, -1))
        slot_z = self.slot_norm(last_pool + slot_z + legal_special_z)
        return global_z, slot_z, cells, cell_valid

    def forward(
        self,
        x: torch.Tensor,
        history_mask: torch.Tensor | None = None,
        slot: torch.Tensor | None = None,
        action_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        global_z, slot_z, cells, cell_valid = self.encode_grid(x, history_mask, slot, action_mask)
        map_logits = self.map_head(cells[:, -1]).reshape(x.shape[0], H * W, 2)
        map_logits = map_logits.masked_fill(~cell_valid.unsqueeze(-1), -1e4)

        logits = x.new_full((x.shape[0], ACTIONS), -1e4)
        logits[:, 0:48] = map_logits[:, :, 0]
        logits[:, 48:96] = map_logits[:, :, 1]
        logits[:, 96:99] = self.special_head(slot_z)
        return logits, self.value(global_z).squeeze(-1)
