"""短剧文本工作台的内置清单。"""

from app.ai.images import MAX_COVER_BYTES
from app.core.upload_limit import MULTIPART_OVERHEAD
from app.plugins.drama.agent_tools import DRAMA_AGENT_TOOLS
from app.plugins.drama.api import assets, canvas, canvas_ws, episodes, images, media_exports, references, tasks, videos
from app.plugins.drama.canvas_export_handler import CanvasExportHandler
from app.plugins.drama.canvas_handler import CanvasHandler
from app.plugins.drama.canvas_lip_sync_handler import CanvasLipSyncHandler
from app.plugins.drama.canvas_transfer import CANVAS_TRANSFER_RULES
from app.plugins.drama.canvas_video_enhance_handler import CanvasVideoEnhanceHandler
from app.plugins.drama.canvas_video_erase_handler import CanvasVideoEraseHandler
from app.plugins.drama.handlers import DramaHandler
from app.plugins.drama.image_handler import ImageHandler
from app.plugins.drama.merge_handler import MergeHandler
from app.plugins.drama.services.canvas_media import MAX_VIDEO_UPLOAD_BYTES
from app.plugins.drama.services.canvas_stage3d import MAX_STAGE3D_VIDEO_BUNDLE_BYTES
from app.plugins.drama.settings import DRAMA_SETTINGS_SCHEMA
from app.plugins.drama.transfer import TRANSFER_RULES, backup_notice, backup_state, validate_backup
from app.plugins.drama.video_handler import VideoHandler
from app.plugins.manifest import PluginManifest

MANIFEST = PluginManifest(
    id="drama",
    name="短剧",
    description="将小说章节改编成短剧，生成素材图片与分镜视频，拼接导出成片，并提供无限创作画布。",
    version="1.2.0",
    settings_schema=DRAMA_SETTINGS_SCHEMA,
    routers=(episodes.router, assets.router, images.router, references.router, videos.router, media_exports.router,
             tasks.router, canvas.router, canvas_ws.router),
    task_handlers=(
        DramaHandler(),
        ImageHandler(),
        VideoHandler(),
        MergeHandler(),
        CanvasHandler(),
        CanvasExportHandler(),
        CanvasVideoEraseHandler(),
        CanvasVideoEnhanceHandler(),
        CanvasLipSyncHandler(),
    ),
    transfer_rules=TRANSFER_RULES + CANVAS_TRANSFER_RULES,
    not_exported={
        "drama_asset_images": "原图、缩略图和生成记录属于原部署媒体存储，单书导入后可重新生成",
        "drama_episode_model_preferences": "每个操作账号选用的模型配置仅适用于当前实例",
        "drama_canvas_model_preferences": "每个操作账号在画布选用的模型配置仅适用于当前实例",
        "drama_shot_videos": "分镜视频、海报与生成版本依赖原部署的媒体存储",
        "drama_exports": "成片文件及导出历史依赖原部署的媒体存储",
        "drama_canvas_exports": "画布时间线成片文件及导出历史依赖原部署的媒体存储",
    },
    transfer_validator=validate_backup,
    transfer_snapshot=backup_state,
    transfer_notice=backup_notice,
    upload_limits=(
        ("POST", "/plugins/drama/assets/{owner_type}/{owner_id}/images/upload",
         MAX_COVER_BYTES + MULTIPART_OVERHEAD, "图片过大，上限为 10MB"),
        ("POST", "/plugins/drama/canvases/{cid}/nodes/{nid}/upload",
         MAX_VIDEO_UPLOAD_BYTES + MULTIPART_OVERHEAD, "上传文件过大，视频上限为 200MB"),
        ("POST", "/plugins/drama/canvases/{cid}/nodes/{nid}/stage3d-render",
         MAX_COVER_BYTES + MULTIPART_OVERHEAD, "3D 渲染参考图过大，上限为 10MB"),
        ("POST", "/plugins/drama/canvases/{cid}/nodes/{nid}/stage3d-render-video",
         MAX_STAGE3D_VIDEO_BUNDLE_BYTES + MULTIPART_OVERHEAD, "3D 动画渲染帧包过大，上限为 50MB"),
    ),
    agent_tools=DRAMA_AGENT_TOOLS,
)
