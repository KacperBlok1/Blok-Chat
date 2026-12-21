import type { McpToolPreset } from './types';

/**
 * Pure runtime constants and preset builders shared safely between the Node.js
 * Extension Host and the browser Webview bundle (zero Node.js / VS Code imports).
 */
export const BLENDER_ESSENTIAL_TOOLS = [
  'execute_blender_code',
  'get_objects_summary',
  'get_object_detail_summary',
  'render_viewport_to_path',
  'render_thumbnail_to_path',
  'jump_to_view3d_object_by_name',
  'search_api_docs',
];

export const BLENDER_MODELING_TOOLS = [
  'execute_blender_code',
  'get_objects_summary',
  'get_object_detail_summary',
  'render_viewport_to_path',
  'jump_to_view3d_object_by_name',
];

export const BLENDER_SHADING_RENDER_BASE_TOOLS = [
  'execute_blender_code',
  'get_objects_summary',
  'get_object_detail_summary',
  'render_viewport_to_path',
  'render_thumbnail_to_path',
  'search_api_docs',
];

export const ROBLOX_DEFAULT_LUAU_TOOLS = [
  'get_file_tree',
  'get_project_structure',
  'search_objects',
  'get_instance_properties',
  'get_instance_children',
  'get_script_source',
  'set_script_source',
  'edit_script',
];

export function getBuiltInMcpPresets(
  serverId: string,
  availableToolNames: string[] = []
): McpToolPreset[] {
  const cleanId = serverId.trim().toLowerCase();

  if (cleanId.startsWith('blender')) {
    const shadingExtra = availableToolNames.filter((name) =>
      /material|shader|node|light|world|camera|render_.*_to_path/i.test(name)
    );
    const shadingSet = Array.from(
      new Set([...BLENDER_SHADING_RENDER_BASE_TOOLS, ...shadingExtra])
    );

    return [
      {
        id: 'builtin:blender-essential',
        name: `Podstawowe (${BLENDER_ESSENTIAL_TOOLS.length})`,
        tools: [...BLENDER_ESSENTIAL_TOOLS],
      },
      {
        id: 'builtin:blender-modeling',
        name: 'Modelowanie',
        tools: [...BLENDER_MODELING_TOOLS],
      },
      {
        id: 'builtin:blender-shading',
        name: 'Shading & Render',
        tools: shadingSet,
      },
    ];
  }

  if (cleanId.includes('roblox')) {
    const luauTools =
      availableToolNames.length > 0
        ? availableToolNames.filter(
            (name) =>
              /tree|hierarchy|explorer|children|script|luau|source|property|properties|search|find|get_instance|inspect/i.test(
                name
              ) && !/^(?:delete_|destroy_|remove_|clear_)/i.test(name)
          )
        : [...ROBLOX_DEFAULT_LUAU_TOOLS];
    const readOnlyTools = availableToolNames.filter((name) =>
      /^(?:get_|list_|search_|read_|find_|inspect_)/i.test(name)
    );
    const presets: McpToolPreset[] = [
      {
        id: 'builtin:roblox-luau',
        name: 'Explorer & Luau',
        tools:
          luauTools.length > 0 ? luauTools : [...ROBLOX_DEFAULT_LUAU_TOOLS],
      },
    ];
    if (readOnlyTools.length > 0) {
      presets.push({
        id: 'builtin:roblox-readonly',
        name: 'Tylko odczyt',
        tools: readOnlyTools,
      });
    }
    return presets;
  }

  if (availableToolNames.length > 0) {
    const readOnlyTools = availableToolNames.filter((name) =>
      /^(?:get_|list_|search_|read_|find_|inspect_)/i.test(name)
    );
    if (
      readOnlyTools.length > 0 &&
      readOnlyTools.length < availableToolNames.length
    ) {
      return [
        {
          id: 'builtin:readonly',
          name: 'Tylko odczyt',
          tools: readOnlyTools,
        },
      ];
    }
  }

  return [];
}
