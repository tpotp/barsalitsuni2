(module
  (type (;0;) (func (param i32 i32 i32 i32)))
  (type (;1;) (func (param i32 i32 i32 i32 i32 i32 i32)))
  (type (;2;) (func (param i32 i32 i32 i32 i32)))
  (type (;3;) (func (param i32 i32 i32)))
  (type (;4;) (func (param i32 i32 i32 i32 i32 i32 i32 i32)))
  (func (;0;) (type 2) (param i32 i32 i32 i32 i32)
    (local i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 v128 v128 v128 v128 v128 v128)
    local.get 3
    i32.const 1
    i32.eq
    if  ;; label = @1
      loop  ;; label = @2
        local.get 4
        local.get 5
        i32.gt_s
        if  ;; label = @3
          local.get 2
          local.get 5
          i32.const 2
          i32.shl
          i32.add
          i32.const 0
          i32.store
          local.get 5
          i32.const 1
          i32.add
          local.set 5
          br 1 (;@2;)
        end
      end
      return
    end
    local.get 3
    i32.const 1
    i32.sub
    local.set 8
    local.get 3
    i32.const 2
    i32.shl
    local.set 14
    loop  ;; label = @1
      local.get 3
      local.get 5
      i32.gt_s
      if  ;; label = @2
        local.get 1
        local.get 5
        i32.const 2
        i32.shl
        i32.add
        local.get 0
        local.get 5
        i32.add
        i32.load8_u
        i32.store
        local.get 5
        i32.const 1
        i32.add
        local.set 5
        br 1 (;@1;)
      end
    end
    i32.const 1
    local.set 10
    loop  ;; label = @1
      local.get 4
      local.get 10
      i32.gt_s
      if  ;; label = @2
        local.get 3
        local.get 10
        i32.mul
        local.tee 5
        local.get 0
        i32.add
        local.tee 15
        local.get 3
        i32.sub
        local.set 11
        local.get 1
        local.get 5
        i32.const 2
        i32.shl
        i32.add
        local.tee 18
        local.get 14
        i32.sub
        local.set 16
        local.get 18
        local.get 15
        i32.load8_u offset=1
        local.tee 5
        local.get 15
        i32.load8_u
        local.tee 7
        i32.sub
        local.get 7
        local.get 5
        i32.sub
        local.get 5
        local.get 7
        i32.gt_s
        select
        local.tee 7
        local.get 16
        i32.load
        i32.add
        local.tee 9
        local.get 16
        i32.load offset=4
        local.get 7
        i32.add
        local.get 11
        i32.load8_u
        local.tee 7
        local.get 5
        i32.sub
        local.get 5
        local.get 7
        i32.sub
        local.get 5
        local.get 7
        i32.lt_s
        select
        i32.add
        local.tee 5
        i32.gt_s
        if (result i32)  ;; label = @3
          local.get 5
        else
          local.get 9
        end
        i32.store
        i32.const 1
        local.set 7
        loop  ;; label = @3
          local.get 7
          i32.const 15
          i32.add
          local.get 8
          i32.const 1
          i32.sub
          i32.le_s
          if  ;; label = @4
            local.get 7
            i32.const 2
            i32.shl
            local.tee 5
            local.get 16
            i32.add
            local.set 9
            local.get 5
            local.get 18
            i32.add
            local.get 15
            local.get 7
            i32.const 1
            i32.add
            i32.add
            v128.load
            local.tee 21
            local.get 15
            local.get 7
            i32.const 1
            i32.sub
            i32.add
            v128.load
            local.tee 20
            i8x16.max_u
            local.get 21
            local.get 20
            i8x16.min_u
            i8x16.sub
            local.tee 22
            i16x8.extend_low_i8x16_u
            local.tee 23
            i32x4.extend_low_i16x8_u
            local.get 9
            v128.load
            local.get 9
            i32.const 4
            i32.sub
            v128.load
            local.get 7
            local.get 11
            i32.add
            v128.load
            local.tee 24
            local.get 20
            i8x16.max_u
            local.get 24
            local.get 20
            i8x16.min_u
            i8x16.sub
            local.tee 20
            i16x8.extend_low_i8x16_u
            local.tee 25
            i32x4.extend_low_i16x8_u
            i32x4.add
            local.get 9
            v128.load offset=4
            local.get 24
            local.get 21
            i8x16.max_u
            local.get 24
            local.get 21
            i8x16.min_u
            i8x16.sub
            local.tee 21
            i16x8.extend_low_i8x16_u
            local.tee 24
            i32x4.extend_low_i16x8_u
            i32x4.add
            i32x4.min_s
            i32x4.min_s
            i32x4.add
            v128.store
            local.get 7
            i32.const 4
            i32.add
            i32.const 2
            i32.shl
            local.tee 5
            local.get 16
            i32.add
            local.set 9
            local.get 5
            local.get 18
            i32.add
            local.get 23
            i32x4.extend_high_i16x8_u
            local.get 9
            v128.load
            local.get 9
            i32.const 4
            i32.sub
            v128.load
            local.get 25
            i32x4.extend_high_i16x8_u
            i32x4.add
            local.get 9
            v128.load offset=4
            local.get 24
            i32x4.extend_high_i16x8_u
            i32x4.add
            i32x4.min_s
            i32x4.min_s
            i32x4.add
            v128.store
            local.get 7
            i32.const 8
            i32.add
            i32.const 2
            i32.shl
            local.tee 5
            local.get 16
            i32.add
            local.set 9
            local.get 5
            local.get 18
            i32.add
            local.get 22
            i16x8.extend_high_i8x16_u
            local.tee 22
            i32x4.extend_low_i16x8_u
            local.get 9
            v128.load
            local.get 9
            i32.const 4
            i32.sub
            v128.load
            local.get 20
            i16x8.extend_high_i8x16_u
            local.tee 20
            i32x4.extend_low_i16x8_u
            i32x4.add
            local.get 9
            v128.load offset=4
            local.get 21
            i16x8.extend_high_i8x16_u
            local.tee 21
            i32x4.extend_low_i16x8_u
            i32x4.add
            i32x4.min_s
            i32x4.min_s
            i32x4.add
            v128.store
            local.get 7
            i32.const 12
            i32.add
            i32.const 2
            i32.shl
            local.tee 5
            local.get 16
            i32.add
            local.set 9
            local.get 5
            local.get 18
            i32.add
            local.get 22
            i32x4.extend_high_i16x8_u
            local.get 9
            v128.load
            local.get 9
            i32.const 4
            i32.sub
            v128.load
            local.get 20
            i32x4.extend_high_i16x8_u
            i32x4.add
            local.get 9
            v128.load offset=4
            local.get 21
            i32x4.extend_high_i16x8_u
            i32x4.add
            i32x4.min_s
            i32x4.min_s
            i32x4.add
            v128.store
            local.get 7
            i32.const 16
            i32.add
            local.set 7
            br 1 (;@3;)
          end
        end
        loop  ;; label = @3
          local.get 7
          local.get 8
          i32.lt_s
          if  ;; label = @4
            local.get 15
            local.get 7
            i32.const 1
            i32.add
            i32.add
            i32.load8_u
            local.tee 17
            local.get 15
            local.get 7
            i32.const 1
            i32.sub
            i32.add
            i32.load8_u
            local.tee 5
            i32.sub
            local.get 5
            local.get 17
            i32.sub
            local.get 5
            local.get 17
            i32.lt_s
            select
            local.tee 12
            local.get 16
            local.get 7
            i32.const 2
            i32.shl
            i32.add
            local.tee 13
            i32.load
            i32.add
            local.tee 19
            local.get 13
            i32.const 4
            i32.sub
            i32.load
            local.get 12
            i32.add
            local.get 7
            local.get 11
            i32.add
            i32.load8_u
            local.tee 9
            local.get 5
            i32.sub
            local.get 5
            local.get 9
            i32.sub
            local.get 5
            local.get 9
            i32.lt_s
            select
            i32.add
            local.tee 5
            i32.le_s
            if  ;; label = @5
              local.get 19
              local.set 5
            end
            local.get 18
            local.get 7
            i32.const 2
            i32.shl
            i32.add
            local.get 13
            i32.load offset=4
            local.get 12
            i32.add
            local.get 9
            local.get 17
            i32.sub
            local.get 17
            local.get 9
            i32.sub
            local.get 9
            local.get 17
            i32.gt_s
            select
            i32.add
            local.tee 9
            local.get 5
            i32.lt_s
            if (result i32)  ;; label = @5
              local.get 9
            else
              local.get 5
            end
            i32.store
            local.get 7
            i32.const 1
            i32.add
            local.set 7
            br 1 (;@3;)
          end
        end
        local.get 18
        local.get 8
        i32.const 2
        i32.shl
        local.tee 5
        i32.add
        local.get 8
        local.get 15
        i32.add
        i32.load8_u
        local.tee 7
        local.get 15
        local.get 8
        i32.const 1
        i32.sub
        i32.add
        i32.load8_u
        local.tee 9
        i32.sub
        local.get 9
        local.get 7
        i32.sub
        local.get 7
        local.get 9
        i32.gt_s
        select
        local.tee 7
        local.get 5
        local.get 16
        i32.add
        local.tee 5
        i32.load
        i32.add
        local.tee 12
        local.get 5
        i32.const 4
        i32.sub
        i32.load
        local.get 7
        i32.add
        local.get 8
        local.get 11
        i32.add
        i32.load8_u
        local.tee 5
        local.get 9
        i32.sub
        local.get 9
        local.get 5
        i32.sub
        local.get 5
        local.get 9
        i32.gt_s
        select
        i32.add
        local.tee 5
        i32.gt_s
        if (result i32)  ;; label = @3
          local.get 5
        else
          local.get 12
        end
        i32.store
        local.get 10
        i32.const 1
        i32.add
        local.set 10
        br 1 (;@1;)
      end
    end
    local.get 1
    local.get 4
    i32.const 1
    i32.sub
    local.get 3
    i32.mul
    i32.const 2
    i32.shl
    i32.add
    local.tee 7
    i32.load
    local.set 5
    i32.const 1
    local.set 0
    loop  ;; label = @1
      local.get 0
      local.get 3
      i32.lt_s
      if  ;; label = @2
        local.get 7
        local.get 0
        i32.const 2
        i32.shl
        i32.add
        i32.load
        local.tee 9
        local.get 5
        i32.lt_s
        if  ;; label = @3
          local.get 0
          local.set 6
          local.get 9
          local.set 5
        end
        local.get 0
        i32.const 1
        i32.add
        local.set 0
        br 1 (;@1;)
      end
    end
    local.get 2
    local.get 4
    i32.const 1
    i32.sub
    i32.const 2
    i32.shl
    i32.add
    local.get 6
    i32.store
    local.get 4
    i32.const 2
    i32.sub
    local.set 7
    loop  ;; label = @1
      local.get 7
      i32.const 0
      i32.ge_s
      if  ;; label = @2
        local.get 2
        local.get 7
        i32.const 1
        i32.add
        i32.const 2
        i32.shl
        i32.add
        i32.load
        local.tee 6
        local.set 0
        local.get 1
        local.get 3
        local.get 7
        i32.mul
        i32.const 2
        i32.shl
        i32.add
        local.tee 9
        local.get 6
        i32.const 2
        i32.shl
        i32.add
        i32.load
        local.set 5
        local.get 6
        i32.const 0
        i32.gt_s
        if  ;; label = @3
          local.get 9
          local.get 6
          i32.const 1
          i32.sub
          local.tee 10
          i32.const 2
          i32.shl
          i32.add
          i32.load
          local.tee 4
          local.get 5
          i32.lt_s
          if  ;; label = @4
            local.get 4
            local.set 5
            local.get 10
            local.set 0
          end
        end
        local.get 2
        local.get 7
        i32.const 2
        i32.shl
        i32.add
        local.get 6
        local.get 8
        i32.lt_s
        if (result i32)  ;; label = @3
          local.get 9
          local.get 6
          i32.const 1
          i32.add
          local.tee 4
          i32.const 2
          i32.shl
          i32.add
          i32.load
          local.get 5
          i32.lt_s
          if (result i32)  ;; label = @4
            local.get 4
          else
            local.get 0
          end
        else
          local.get 0
        end
        i32.store
        local.get 7
        i32.const 1
        i32.sub
        local.set 7
        br 1 (;@1;)
      end
    end)
  (func (;1;) (type 0) (param i32 i32 i32 i32)
    (local i32 i32 i32 i32 i32 i32)
    loop  ;; label = @1
      local.get 3
      local.get 7
      i32.gt_s
      if  ;; label = @2
        local.get 7
        i32.const 32
        i32.add
        local.tee 4
        local.get 3
        local.get 3
        local.get 4
        i32.gt_s
        select
        local.set 8
        i32.const 0
        local.set 4
        loop  ;; label = @3
          local.get 2
          local.get 4
          i32.gt_s
          if  ;; label = @4
            local.get 4
            i32.const 32
            i32.add
            local.tee 5
            local.get 2
            local.get 2
            local.get 5
            i32.gt_s
            select
            local.set 9
            local.get 7
            local.set 5
            loop  ;; label = @5
              local.get 5
              local.get 8
              i32.lt_s
              if  ;; label = @6
                local.get 4
                local.set 6
                loop  ;; label = @7
                  local.get 6
                  local.get 9
                  i32.lt_s
                  if  ;; label = @8
                    local.get 1
                    local.get 3
                    local.get 6
                    i32.mul
                    local.get 5
                    i32.add
                    i32.add
                    local.get 0
                    local.get 2
                    local.get 5
                    i32.mul
                    local.get 6
                    i32.add
                    i32.add
                    i32.load8_u
                    i32.store8
                    local.get 6
                    i32.const 1
                    i32.add
                    local.set 6
                    br 1 (;@7;)
                  end
                end
                local.get 5
                i32.const 1
                i32.add
                local.set 5
                br 1 (;@5;)
              end
            end
            local.get 4
            i32.const 32
            i32.add
            local.set 4
            br 1 (;@3;)
          end
        end
        local.get 7
        i32.const 32
        i32.add
        local.set 7
        br 1 (;@1;)
      end
    end)
  (func (;2;) (type 0) (param i32 i32 i32 i32)
    (local i32 i32 i32 i32 i32 i32)
    loop  ;; label = @1
      local.get 3
      local.get 7
      i32.gt_s
      if  ;; label = @2
        local.get 7
        i32.const 32
        i32.add
        local.tee 4
        local.get 3
        local.get 3
        local.get 4
        i32.gt_s
        select
        local.set 8
        i32.const 0
        local.set 4
        loop  ;; label = @3
          local.get 2
          local.get 4
          i32.gt_s
          if  ;; label = @4
            local.get 4
            i32.const 32
            i32.add
            local.tee 5
            local.get 2
            local.get 2
            local.get 5
            i32.gt_s
            select
            local.set 9
            local.get 7
            local.set 5
            loop  ;; label = @5
              local.get 5
              local.get 8
              i32.lt_s
              if  ;; label = @6
                local.get 4
                local.set 6
                loop  ;; label = @7
                  local.get 6
                  local.get 9
                  i32.lt_s
                  if  ;; label = @8
                    local.get 1
                    local.get 3
                    local.get 6
                    i32.mul
                    local.get 5
                    i32.add
                    i32.const 2
                    i32.shl
                    i32.add
                    local.get 0
                    local.get 2
                    local.get 5
                    i32.mul
                    local.get 6
                    i32.add
                    i32.const 2
                    i32.shl
                    i32.add
                    i32.load
                    i32.store
                    local.get 6
                    i32.const 1
                    i32.add
                    local.set 6
                    br 1 (;@7;)
                  end
                end
                local.get 5
                i32.const 1
                i32.add
                local.set 5
                br 1 (;@5;)
              end
            end
            local.get 4
            i32.const 32
            i32.add
            local.set 4
            br 1 (;@3;)
          end
        end
        local.get 7
        i32.const 32
        i32.add
        local.set 7
        br 1 (;@1;)
      end
    end)
  (func (;3;) (type 1) (param i32 i32 i32 i32 i32 i32 i32)
    (local i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32)
    local.get 3
    local.tee 9
    local.get 4
    i32.const 1
    i32.add
    i32.const 2
    i32.shl
    i32.add
    local.set 13
    i32.const 1
    local.set 3
    loop  ;; label = @1
      local.get 3
      i32.const 1
      i32.shl
      local.tee 7
      local.get 4
      i32.le_s
      if  ;; label = @2
        local.get 7
        local.set 3
        br 1 (;@1;)
      end
    end
    local.get 4
    local.get 6
    i32.sub
    local.set 14
    loop  ;; label = @1
      local.get 5
      local.get 11
      i32.gt_s
      if  ;; label = @2
        i32.const 1
        local.set 7
        loop  ;; label = @3
          local.get 4
          local.get 7
          i32.ge_s
          if  ;; label = @4
            local.get 9
            local.get 7
            i32.const 2
            i32.shl
            i32.add
            local.get 7
            i32.const 0
            local.get 7
            i32.sub
            i32.and
            i32.store
            local.get 7
            i32.const 1
            i32.add
            local.set 7
            br 1 (;@3;)
          end
        end
        local.get 13
        i32.const 0
        local.get 4
        memory.fill
        local.get 2
        local.get 6
        local.get 11
        i32.mul
        i32.const 2
        i32.shl
        i32.add
        local.set 15
        i32.const 0
        local.set 10
        loop  ;; label = @3
          local.get 6
          local.get 10
          i32.gt_s
          if  ;; label = @4
            local.get 15
            local.get 10
            i32.const 2
            i32.shl
            i32.add
            i32.load
            i32.const 1
            i32.add
            local.set 12
            i32.const 0
            local.set 7
            local.get 3
            local.set 8
            loop  ;; label = @5
              local.get 8
              i32.const 0
              i32.gt_s
              if  ;; label = @6
                local.get 7
                local.get 8
                i32.add
                local.tee 17
                local.get 4
                i32.le_s
                if  ;; label = @7
                  local.get 9
                  local.get 17
                  i32.const 2
                  i32.shl
                  i32.add
                  i32.load
                  local.tee 16
                  local.get 12
                  i32.lt_s
                  if  ;; label = @8
                    local.get 12
                    local.get 16
                    i32.sub
                    local.set 12
                    local.get 17
                    local.set 7
                  end
                end
                local.get 8
                i32.const 1
                i32.shr_s
                local.set 8
                br 1 (;@5;)
              end
            end
            local.get 7
            local.get 13
            i32.add
            i32.const 1
            i32.store8
            local.get 7
            i32.const 1
            i32.add
            local.set 7
            loop  ;; label = @5
              local.get 4
              local.get 7
              i32.ge_s
              if  ;; label = @6
                local.get 9
                local.get 7
                i32.const 2
                i32.shl
                i32.add
                local.tee 8
                local.get 8
                i32.load
                i32.const 1
                i32.sub
                i32.store
                local.get 7
                local.get 7
                i32.const 0
                local.get 7
                i32.sub
                i32.and
                i32.add
                local.set 7
                br 1 (;@5;)
              end
            end
            local.get 10
            i32.const 1
            i32.add
            local.set 10
            br 1 (;@3;)
          end
        end
        local.get 1
        local.get 11
        local.get 14
        i32.mul
        i32.const 2
        i32.shl
        i32.add
        local.set 10
        local.get 0
        local.get 4
        local.get 11
        i32.mul
        i32.const 2
        i32.shl
        i32.add
        local.set 12
        i32.const 0
        local.set 7
        loop  ;; label = @3
          local.get 4
          local.get 7
          i32.gt_s
          if  ;; label = @4
            local.get 7
            local.get 13
            i32.add
            i32.load8_u
            if  ;; label = @5
              local.get 7
              i32.const 1
              i32.add
              local.set 7
              br 2 (;@3;)
            end
            local.get 7
            local.set 8
            loop  ;; label = @5
              local.get 4
              local.get 7
              i32.gt_s
              if (result i32)  ;; label = @6
                local.get 7
                local.get 13
                i32.add
                i32.load8_u
              else
                i32.const 1
              end
              i32.eqz
              if  ;; label = @6
                local.get 7
                i32.const 1
                i32.add
                local.set 7
                br 1 (;@5;)
              end
            end
            local.get 10
            local.get 12
            local.get 8
            i32.const 2
            i32.shl
            i32.add
            local.get 7
            local.get 8
            i32.sub
            i32.const 2
            i32.shl
            local.tee 8
            memory.copy
            local.get 8
            local.get 10
            i32.add
            local.set 10
            br 1 (;@3;)
          end
        end
        local.get 11
        i32.const 1
        i32.add
        local.set 11
        br 1 (;@1;)
      end
    end)
  (func (;4;) (type 1) (param i32 i32 i32 i32 i32 i32 i32)
    (local i32 i32 i32 i32 i32 i32 i32)
    loop  ;; label = @1
      local.get 6
      local.get 9
      i32.gt_s
      if  ;; label = @2
        local.get 0
        local.get 1
        local.get 2
        local.get 4
        local.get 9
        i32.sub
        local.tee 10
        local.get 5
        call 0
        local.get 10
        i32.const 1
        i32.sub
        local.set 13
        i32.const 0
        local.set 7
        loop  ;; label = @3
          local.get 5
          local.get 7
          i32.gt_s
          if  ;; label = @4
            local.get 3
            local.get 6
            local.get 7
            i32.mul
            local.get 9
            i32.add
            i32.const 2
            i32.shl
            i32.add
            local.get 2
            local.get 7
            i32.const 2
            i32.shl
            i32.add
            i32.load
            local.tee 8
            i32.store
            local.get 0
            local.get 7
            local.get 10
            i32.mul
            i32.add
            local.set 11
            local.get 0
            local.get 7
            local.get 13
            i32.mul
            i32.add
            local.set 12
            local.get 8
            i32.const 0
            i32.gt_s
            if  ;; label = @5
              local.get 12
              local.get 11
              local.get 8
              memory.copy
            end
            local.get 8
            local.get 12
            i32.add
            local.get 11
            local.get 8
            i32.const 1
            i32.add
            i32.add
            local.get 10
            local.get 8
            i32.sub
            i32.const 1
            i32.sub
            memory.copy
            local.get 7
            i32.const 1
            i32.add
            local.set 7
            br 1 (;@3;)
          end
        end
        local.get 9
        i32.const 1
        i32.add
        local.set 9
        br 1 (;@1;)
      end
    end)
  (func (;5;) (type 3) (param i32 i32 i32)
    (local i32 i32)
    loop  ;; label = @1
      local.get 2
      local.get 3
      i32.gt_s
      if  ;; label = @2
        local.get 1
        local.get 3
        i32.add
        local.get 0
        local.get 3
        i32.const 2
        i32.shl
        i32.add
        local.tee 4
        i32.load8_u
        i32.const 77
        i32.mul
        local.get 4
        i32.load8_u offset=1
        i32.const 150
        i32.mul
        i32.add
        local.get 4
        i32.load8_u offset=2
        i32.const 29
        i32.mul
        i32.add
        i32.const 8
        i32.shr_u
        i32.store8
        local.get 3
        i32.const 1
        i32.add
        local.set 3
        br 1 (;@1;)
      end
    end)
  (func (;6;) (type 4) (param i32 i32 i32 i32 i32 i32 i32 i32)
    (local i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32)
    loop  ;; label = @1
      local.get 6
      local.get 14
      i32.gt_s
      if  ;; label = @2
        local.get 4
        local.get 14
        i32.add
        local.tee 18
        i32.const 1
        i32.add
        local.set 13
        local.get 0
        local.get 2
        local.get 3
        local.get 18
        local.get 5
        call 0
        local.get 5
        i32.const 1
        i32.sub
        local.set 17
        loop  ;; label = @3
          local.get 17
          i32.const 0
          i32.ge_s
          if  ;; label = @4
            local.get 3
            local.get 17
            i32.const 2
            i32.shl
            i32.add
            i32.load
            local.set 8
            local.get 17
            local.get 18
            i32.mul
            local.set 16
            local.get 13
            local.get 17
            i32.mul
            local.set 15
            local.get 7
            if (result i32)  ;; label = @5
              local.get 8
              local.tee 9
              i32.const 1
              i32.sub
              i32.const 0
              local.get 9
              i32.const 0
              i32.gt_s
              select
              local.set 11
              local.get 9
              local.get 18
              i32.const 1
              i32.sub
              local.tee 8
              local.get 8
              local.get 9
              i32.gt_s
              select
            else
              local.get 8
              i32.const 1
              i32.sub
              i32.const 0
              local.get 8
              i32.const 0
              i32.gt_s
              select
              local.set 11
              local.get 8
              i32.const 1
              i32.add
              local.tee 9
              local.get 18
              i32.const 1
              i32.sub
              local.tee 10
              local.get 8
              local.get 10
              i32.lt_s
              select
            end
            local.set 8
            local.get 1
            local.get 11
            local.get 16
            i32.add
            i32.const 2
            i32.shl
            i32.add
            local.tee 10
            i32.load8_u
            local.get 1
            local.get 8
            local.get 16
            i32.add
            i32.const 2
            i32.shl
            i32.add
            local.tee 8
            i32.load8_u
            i32.add
            i32.const 1
            i32.shr_u
            local.set 11
            local.get 10
            i32.load8_u offset=1
            local.get 8
            i32.load8_u offset=1
            i32.add
            i32.const 1
            i32.shr_u
            local.set 12
            local.get 10
            i32.load8_u offset=2
            local.get 8
            i32.load8_u offset=2
            i32.add
            i32.const 1
            i32.shr_u
            local.set 10
            local.get 9
            local.get 18
            i32.lt_s
            if  ;; label = @5
              local.get 0
              local.get 9
              local.get 15
              i32.add
              i32.const 1
              i32.add
              i32.add
              local.get 0
              local.get 9
              local.get 16
              i32.add
              i32.add
              local.get 18
              local.get 9
              i32.sub
              memory.copy
            end
            local.get 9
            i32.const 0
            i32.gt_s
            if  ;; label = @5
              local.get 0
              local.get 15
              i32.add
              local.get 0
              local.get 16
              i32.add
              local.get 9
              memory.copy
            end
            local.get 9
            local.get 15
            i32.add
            local.tee 8
            local.get 0
            i32.add
            local.get 11
            i32.const 77
            i32.mul
            local.get 12
            i32.const 150
            i32.mul
            i32.add
            local.get 10
            i32.const 29
            i32.mul
            i32.add
            i32.const 8
            i32.shr_u
            i32.store8
            local.get 9
            local.get 18
            i32.lt_s
            if  ;; label = @5
              local.get 1
              local.get 8
              i32.const 1
              i32.add
              i32.const 2
              i32.shl
              i32.add
              local.get 1
              local.get 9
              local.get 16
              i32.add
              i32.const 2
              i32.shl
              i32.add
              local.get 18
              local.get 9
              i32.sub
              i32.const 2
              i32.shl
              memory.copy
            end
            local.get 9
            i32.const 0
            i32.gt_s
            if  ;; label = @5
              local.get 1
              local.get 15
              i32.const 2
              i32.shl
              i32.add
              local.get 1
              local.get 16
              i32.const 2
              i32.shl
              i32.add
              local.get 9
              i32.const 2
              i32.shl
              memory.copy
            end
            local.get 1
            local.get 9
            local.get 15
            i32.add
            i32.const 2
            i32.shl
            i32.add
            local.tee 8
            local.get 11
            i32.store8
            local.get 8
            local.get 12
            i32.store8 offset=1
            local.get 8
            local.get 10
            i32.store8 offset=2
            local.get 8
            i32.const 255
            i32.store8 offset=3
            local.get 17
            i32.const 1
            i32.sub
            local.set 17
            br 1 (;@3;)
          end
        end
        local.get 14
        i32.const 1
        i32.add
        local.set 14
        br 1 (;@1;)
      end
    end)
  (memory (;0;) 0)
  (export "lumFromRgba" (func 5))
  (export "findSeam" (func 0))
  (export "removePhase" (func 4))
  (export "replayRemove" (func 3))
  (export "insertPhase" (func 6))
  (export "transposeU8" (func 1))
  (export "transposeU32" (func 2))
  (export "memory" (memory 0)))
