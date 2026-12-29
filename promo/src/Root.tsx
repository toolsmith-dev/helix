import React from "react";
import { Composition } from "remotion";
import {
  CAPTAIN_BLISS_CUES,
  CAPTAIN_WORKFLOW_CUES,
  FORMAT_SPECS,
  FPS,
  SIMPLE_VS_ADVANCED_CUES,
  TOTAL_FRAMES,
} from "./design/tokens";
import { HelixPromo, HelixPromoProps } from "./HelixPromo";
import {
  HelixTeamworkSocial,
  TEAMWORK_SOCIAL_FRAMES,
} from "./HelixTeamworkSocial";
import {
  CAPTAIN_BLISS_FRAMES,
  HelixCaptainBliss,
  HelixCaptainBlissProps,
} from "./HelixCaptainBliss";
import {
  CAPTAIN_WORKFLOW_FRAMES,
  HelixCaptainWorkflow,
  HelixCaptainWorkflowProps,
} from "./HelixCaptainWorkflow";
import {
  HelixSimpleVsAdvanced,
  SIMPLE_VS_ADVANCED_FRAMES,
} from "./HelixSimpleVsAdvanced";

const defaultLandscapeProps: HelixPromoProps = {
  format: "landscape",
  enableAudio: true,
};

const defaultVerticalProps: HelixPromoProps = {
  format: "vertical",
  enableAudio: true,
};

const captainLandscapeProps: HelixCaptainBlissProps = {
  format: "landscape",
  enableAudio: true,
};

const captainVerticalProps: HelixCaptainBlissProps = {
  format: "vertical",
  enableAudio: true,
};

const captainWorkflowLandscapeProps: HelixCaptainWorkflowProps = {
  format: "landscape",
  enableAudio: true,
};

const captainWorkflowVerticalProps: HelixCaptainWorkflowProps = {
  format: "vertical",
  enableAudio: true,
};

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id={FORMAT_SPECS.landscape.id}
        component={HelixPromo as unknown as React.FC<Record<string, unknown>>}
        durationInFrames={TOTAL_FRAMES}
        fps={FPS}
        width={FORMAT_SPECS.landscape.width}
        height={FORMAT_SPECS.landscape.height}
        defaultProps={defaultLandscapeProps as unknown as Record<string, unknown>}
      />
      <Composition
        id={FORMAT_SPECS.vertical.id}
        component={HelixPromo as unknown as React.FC<Record<string, unknown>>}
        durationInFrames={TOTAL_FRAMES}
        fps={FPS}
        width={FORMAT_SPECS.vertical.width}
        height={FORMAT_SPECS.vertical.height}
        defaultProps={defaultVerticalProps as unknown as Record<string, unknown>}
      />
      <Composition
        id={CAPTAIN_BLISS_CUES.idLandscape}
        component={
          HelixCaptainBliss as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={CAPTAIN_BLISS_FRAMES}
        fps={FPS}
        width={1920}
        height={1080}
        defaultProps={captainLandscapeProps as unknown as Record<string, unknown>}
      />
      <Composition
        id={CAPTAIN_BLISS_CUES.idVertical}
        component={
          HelixCaptainBliss as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={CAPTAIN_BLISS_FRAMES}
        fps={FPS}
        width={1080}
        height={1920}
        defaultProps={captainVerticalProps as unknown as Record<string, unknown>}
      />
      <Composition
        id={CAPTAIN_WORKFLOW_CUES.idLandscape}
        component={
          HelixCaptainWorkflow as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={CAPTAIN_WORKFLOW_FRAMES}
        fps={FPS}
        width={1920}
        height={1080}
        defaultProps={
          captainWorkflowLandscapeProps as unknown as Record<string, unknown>
        }
      />
      <Composition
        id={CAPTAIN_WORKFLOW_CUES.idVertical}
        component={
          HelixCaptainWorkflow as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={CAPTAIN_WORKFLOW_FRAMES}
        fps={FPS}
        width={1080}
        height={1920}
        defaultProps={
          captainWorkflowVerticalProps as unknown as Record<string, unknown>
        }
      />
      <Composition
        id={SIMPLE_VS_ADVANCED_CUES.idLandscape}
        component={
          HelixSimpleVsAdvanced as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={SIMPLE_VS_ADVANCED_FRAMES}
        fps={FPS}
        width={1920}
        height={1080}
        defaultProps={{ format: "landscape", enableAudio: true }}
      />
      <Composition
        id={SIMPLE_VS_ADVANCED_CUES.idVertical}
        component={
          HelixSimpleVsAdvanced as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={SIMPLE_VS_ADVANCED_FRAMES}
        fps={FPS}
        width={1080}
        height={1920}
        defaultProps={{ format: "vertical", enableAudio: true }}
      />
      <Composition
        id="HelixTeamworkSocial"
        component={HelixTeamworkSocial}
        durationInFrames={TEAMWORK_SOCIAL_FRAMES}
        fps={FPS}
        width={1920}
        height={1080}
      />
    </>
  );
};
