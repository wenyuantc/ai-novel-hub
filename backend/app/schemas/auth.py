from datetime import datetime
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, field_validator

from app.schemas.community_plugin_public import CommunityPluginPublicOut
from app.schemas.rbac import AuthorizationOut


def _check_password_bytes(v: str) -> str:
    # bcrypt 只接受不超过 72 字节的密码
    if len(v.encode("utf-8")) > 72:
        raise ValueError("密码过长（不超过 72 字节）")
    return v


# 注册、管理员创建用户、重置密码、自助改密共用的密码规则
Password = Annotated[str, Field(min_length=6, max_length=72), AfterValidator(_check_password_bytes)]


class Credentials(BaseModel):
    username: str = Field(min_length=3, max_length=32)
    password: Password

    @field_validator("username")
    @classmethod
    def _strip_username(cls, v: str) -> str:
        v = v.strip()
        if len(v) < 3:
            raise ValueError("用户名至少 3 个字符")
        if any(ch.isspace() for ch in v):
            raise ValueError("用户名不能包含空白字符")
        return v


class UserOut(AuthorizationOut):
    model_config = ConfigDict(from_attributes=True)

    id: int
    username: str
    is_admin: bool
    has_local_password: bool
    created_at: datetime


class AuthConfigOut(BaseModel):
    registration_enabled: bool
    # 部署是否开启 MCP 插件（关闭时前端隐藏入口）
    mcp_enabled: bool = True
    enabled_plugins: list[str] = Field(default_factory=list)
    community_plugins: list[CommunityPluginPublicOut] = Field(default_factory=list)


class ChangePasswordRequest(BaseModel):
    # 原密码只做长度上限，规则不符时也应走「原密码不正确」而不是 422
    old_password: str = Field(min_length=1, max_length=200)
    new_password: Password



class TwoStepRequired(BaseModel):
    two_step_required: Literal[True] = True


class FactorCode(BaseModel):
    code: str = Field(min_length=1, max_length=100)
