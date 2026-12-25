// Starts the iOS app through a scene (UIWindowSceneDelegate). iOS 27 aborts an app built with its SDK that
// doesn't. Expo 57 has the scene delegate but its template doesn't use it; Expo 58's does, so drop this plugin
// with that upgrade.
const { withAppDelegate, withInfoPlist } = require("expo/config-plugins");

const DELEGATE = "class AppDelegate: ExpoAppDelegate {";
// The template's own window: the scene delegate makes it now.
const START =
  /#if os\(iOS\) \|\| os\(tvOS\)\n\s*window = UIWindow\(frame: UIScreen\.main\.bounds\)\n[\s\S]*?#endif\n/;
const SCENE = `
@objc(SceneDelegate)
class SceneDelegate: ExpoAppSceneDelegate {}
`;

function adoptScenes(source) {
  if (source.includes("ExpoAppSceneDelegate")) return source;
  if (!source.includes(DELEGATE) || !START.test(source)) {
    throw new Error("with-scene-lifecycle: Expo's AppDelegate.swift changed; check this plugin");
  }
  return (
    source
      .replace(DELEGATE, "class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {")
      .replace(START, "")
      .trimEnd() +
    "\n" +
    SCENE
  );
}

module.exports = function withSceneLifecycle(config) {
  config = withInfoPlist(config, (c) => {
    c.modResults.UIApplicationSceneManifest = {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: "Default Configuration",
            UISceneDelegateClassName: "$(PRODUCT_MODULE_NAME).SceneDelegate",
          },
        ],
      },
    };
    return c;
  });
  return withAppDelegate(config, (c) => {
    c.modResults.contents = adoptScenes(c.modResults.contents);
    return c;
  });
};
module.exports.adoptScenes = adoptScenes;
